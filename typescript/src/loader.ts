// Loading a phantom: the JSON plus its NIfTI files, from a zip or from any file source.
// No Node APIs: files come in as bytes, so this runs in a browser or Web Worker.

import { unzipSync } from "fflate";
import { allClose, patientToScanner, placedAffine, toMatrix4 } from "./affine.js";
import { applyFunc } from "./func.js";
import { niftiVolume, parseNifti, type Nifti } from "./nifti.js";
import { defaultWarningHandler, formatNiftiRef, isNiftiRef, parsePhantom, type WarningHandler } from "./phantom.js";
import {
  buildResampler,
  contract,
  DEFAULT_MAX_SUBSTEPS,
  densityWeight,
  resamplePlain,
  resampleWeighted,
  type Resampler,
} from "./resample.js";
import type {
  Affine,
  BiftiPhantom,
  NiftiRef,
  Phantom,
  PropertyConfig,
  PropertyValue,
  ResliceTo,
  Shape3,
  Tissue,
  TissueConfig,
  Volume,
} from "./types.js";

/** Bytes of a file. */
export type FileBytes = ArrayBuffer | Uint8Array;

/**
 * Where the NIfTI files come from: a map (or record) from path to bytes, or a function that
 * returns them (sync or async - e.g. a `fetch` against the folder the JSON lives in).
 * Paths are as written in the phantom JSON, relative to the JSON's folder.
 */
export type FileSource =
  | Map<string, FileBytes>
  | Record<string, FileBytes>
  | ((path: string) => FileBytes | Promise<FileBytes>);

export interface LoadOptions {
  /** Receives warnings; default `console.warn`. */
  onWarning?: WarningHandler;
  /** Sample cap per axis for an oblique `reslice_to` (default 8); axis-aligned grids are exact. */
  maxSubsteps?: number;
}

export interface ZipLoadOptions extends LoadOptions {
  /** Path of the phantom JSON in the zip; needed when the zip holds more than one JSON. */
  jsonName?: string;
}

/**
 * Load a phantom from its JSON (text or parsed object) and a source for its NIfTI files.
 *
 * Every map ends up on one grid: `reslice_to` (placed by `move_to`) if the phantom has one,
 * else each tissue's density grid. Numbers stay numbers. See ../README.md.
 */
export async function loadPhantom(json: string | unknown, files: FileSource, options: LoadOptions = {}): Promise<Phantom> {
  const warn = options.onWarning ?? defaultWarningHandler;
  const config = parsePhantom(json, { onWarning: warn });
  return loadFromConfig(config, files, { ...options, onWarning: warn });
}

/**
 * Load a phantom from a zip holding the JSON and its NIfTIs (e.g. the download of the
 * registry browser). NIfTI paths are resolved relative to the JSON inside the zip.
 */
export async function loadPhantomFromZip(zip: FileBytes, options: ZipLoadOptions = {}): Promise<Phantom> {
  const entries = unzipSync(zip instanceof Uint8Array ? zip : new Uint8Array(zip));
  const names = Object.keys(entries).filter((name) => !name.endsWith("/"));
  let jsonName = options.jsonName;
  if (jsonName === undefined) {
    const candidates = names.filter((name) => name.toLowerCase().endsWith(".json"));
    if (candidates.length !== 1) {
      throw new Error(
        candidates.length === 0
          ? "The zip contains no phantom JSON"
          : `The zip contains several JSON files, choose one with jsonName: ${candidates.join(", ")}`,
      );
    }
    jsonName = candidates[0];
  }
  const jsonBytes = entries[normalizePath(jsonName)];
  if (!jsonBytes) throw new Error(`${jsonName} is not in the zip`);
  const dir = dirname(normalizePath(jsonName));
  const text = new TextDecoder().decode(jsonBytes);
  return loadPhantom(
    text,
    (path) => {
      const full = normalizePath(isAbsolute(path) ? path : dir + path);
      const bytes = entries[full];
      if (!bytes) throw new Error(`${path} is not in the zip`);
      return bytes;
    },
    options,
  );
}

/** Load the NIfTI data of an already parsed phantom (e.g. one edited in memory). */
export async function loadFromConfig(config: BiftiPhantom, files: FileSource, options: LoadOptions = {}): Promise<Phantom> {
  const warn = options.onWarning ?? defaultWarningHandler;
  const maxSubsteps = options.maxSubsteps ?? DEFAULT_MAX_SUBSTEPS;
  const read = fileReader(files);

  // Each file is fetched and parsed once, each sub-volume converted once.
  const niftis = new Map<string, Promise<Nifti>>();
  const nifti = (file: string) => {
    let p = niftis.get(file);
    if (!p) {
      p = Promise.resolve(read(file)).then((bytes) => {
        const parsed = parseNifti(bytes, file);
        // NIFTI.md requires the orientation in the sform. The other readers take the sform
        // rows whatever sform_code says; this one falls back to the qform as the NIfTI
        // standard does, so a file without a sform may land elsewhere in them.
        if (parsed.affineSource !== "sform") {
          warn(`${file} has no sform (sform_code = 0), using its ${parsed.affineSource} instead (see NIFTI.md)`);
        }
        return parsed;
      });
      niftis.set(file, p);
    }
    return p;
  };
  const volumes = new Map<string, Volume>();
  const native = async (ref: NiftiRef): Promise<Volume> => {
    const key = formatNiftiRef(ref);
    let v = volumes.get(key);
    if (!v) {
      v = niftiVolume(await nifti(ref.file), ref.index, key);
      volumes.set(key, v);
    }
    return v;
  };

  const tissues: Tissue[] = [];
  for (const [name, tissue] of Object.entries(config.tissues)) {
    tissues.push(await loadTissue(name, tissue, config.resliceTo, native, warn, maxSubsteps));
  }

  const grid = config.resliceTo
    ? { shape: [...config.resliceTo.resolution] as Shape3, affine: placedAffine(config.resliceTo) }
    : { shape: [...tissues[0].density.shape] as Shape3, affine: tissues[0].density.affine };
  if (!config.resliceTo) {
    for (const t of tissues.slice(1)) {
      if (!sameGrid(t.density, grid)) {
        warn(`tissue ${JSON.stringify(t.name)} has another density grid than ${JSON.stringify(tissues[0].name)} (see NIFTI.md)`);
      }
    }
  }

  const position = config.patient?.position ?? "FFS";
  return { config, tissues, grid, patientPosition: position, scannerMatrix: patientToScanner(position) };
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

async function loadTissue(
  name: string,
  tissue: TissueConfig,
  resliceTo: ResliceTo | undefined,
  native: (ref: NiftiRef) => Promise<Volume>,
  warn: WarningHandler,
  maxSubsteps: number,
): Promise<Tissue> {
  const where = `tissue ${JSON.stringify(name)}`;
  // The density map defines the source grid and supplies the weight for everything else.
  const densitySrc = await native(tissue.density);
  realValued(densitySrc, `${where}: density`);
  const target = resliceTo ?? { affine: densitySrc.affine, resolution: densitySrc.shape };
  const outAffine = resliceTo ? placedAffine(resliceTo) : densitySrc.affine;
  const resampler = buildResampler(densitySrc.affine, densitySrc.shape, target.affine, target.resolution, {
    maxSubsteps,
    onWarning: warn,
  });
  const onGrid = (data: Volume["data"], imag?: Volume["data"]): Volume => {
    const v: Volume = { shape: [...target.resolution] as Shape3, affine: outAffine.map((r) => [...r]) as Affine, data };
    if (imag) v.imag = imag;
    return v;
  };

  const density = resampler.kind === "identity" ? densitySrc : onGrid(resamplePlain(resampler, densitySrc.data));

  // The weight and its sum are only needed when something is actually resampled.
  let weighting: { weight: Float64Array; sum: Volume["data"] } | undefined;
  const weights = () => {
    if (!weighting) {
      const weight = densityWeight(densitySrc.data);
      weighting = { weight, sum: contract(resampler, weight) };
    }
    return weighting;
  };

  const resampleMap = (src: Volume, label: string): Volume => {
    if (resampler.kind === "identity" && sameGrid(src, densitySrc)) return src;
    let r: Resampler = resampler;
    let weighted = true;
    if (!sameGrid(src, densitySrc)) {
      // NIFTI.md requires one grid per phantom; a non-conforming map cannot use the
      // density weight, so it is averaged unweighted.
      warn(`${label} does not share the density map's grid (see NIFTI.md); resampling it unweighted, so its values may be diluted near edges`);
      r = buildResampler(src.affine, src.shape, target.affine, target.resolution, { maxSubsteps, onWarning: warn });
      weighted = false;
    }
    const one = (data: ArrayLike<number>) => {
      if (!weighted) return resamplePlain(r, data);
      const { weight, sum } = weights();
      return resampleWeighted(r, data, weight, sum);
    };
    return onGrid(one(src.data), src.imag ? one(src.imag) : undefined);
  };

  const prop = async (cfg: PropertyConfig, label: string, complexAllowed: boolean): Promise<PropertyValue> => {
    if (typeof cfg === "number") return cfg;
    const ref = isNiftiRef(cfg) ? cfg : cfg.file;
    let volume = resampleMap(await native(ref), label);
    // A func acts on the resampled values, as in the other implementations.
    if (!isNiftiRef(cfg)) volume = applyFunc(cfg.func, volume);
    if (!complexAllowed) realValued(volume, label);
    return volume;
  };
  const channels = (cfgs: PropertyConfig[], key: string) =>
    Promise.all(cfgs.map((cfg, i) => prop(cfg, `${where}: ${key}[${i}]`, true)));

  return {
    name,
    density,
    T1: await prop(tissue.T1, `${where}: T1`, false),
    T2: await prop(tissue.T2, `${where}: T2`, false),
    T2dash: await prop(tissue.T2dash, `${where}: T2'`, false),
    ADC: await prop(tissue.ADC, `${where}: ADC`, false),
    dB0: await prop(tissue.dB0, `${where}: dB0`, false),
    B1tx: await channels(tissue.B1tx, "B1+"),
    B1rx: await channels(tissue.B1rx, "B1-"),
  };
}

function realValued(volume: Volume, label: string) {
  if (volume.imag) throw new Error(`${label} must be real-valued, got complex data`);
}

function sameGrid(a: { shape: Shape3; affine: Affine }, b: { shape: Shape3; affine: Affine }): boolean {
  return a.shape.every((n, i) => n === b.shape[i]) && allClose(toMatrix4(a.affine), toMatrix4(b.affine));
}

function fileReader(files: FileSource): (path: string) => FileBytes | Promise<FileBytes> {
  if (typeof files === "function") return files;
  const get =
    files instanceof Map ? (key: string) => files.get(key) : (key: string) => (Object.prototype.hasOwnProperty.call(files, key) ? files[key] : undefined);
  return (path) => {
    const bytes = get(path) ?? get(normalizePath(path));
    if (bytes === undefined) throw new Error(`NIfTI file ${path} was not provided`);
    return bytes;
  };
}

function isAbsolute(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

/** Forward slashes, no `.` segments, `..` resolved where possible. */
export function normalizePath(path: string): string {
  const parts: string[] = [];
  const lead = path.startsWith("/") ? "/" : "";
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
    else parts.push(part);
  }
  return lead + parts.join("/");
}

function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i + 1);
}
