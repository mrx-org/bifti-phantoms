// Saving a loaded phantom as a self-contained folder: the phantom JSON plus one NIfTI per
// property, with the same layout as the other implementations (../../README.md#saving).
// Files come back as bytes, so this runs in a browser or Web Worker too.

import { zipSync } from "fflate";
import { writeNiftiStack } from "./nifti_write.js";
import { stringifyPhantom } from "./phantom.js";
import type { BiftiPhantom, Phantom, PropertyConfig, PropertyValue, Tissue, TissueConfig, Volume } from "./types.js";

export interface SaveOptions {
  /** Name of the phantom JSON; the NIfTIs are named after it. Default `phantom.json`. */
  jsonName?: string;
  /**
   * Store a map as a constant when its RMS deviation from the real part of its mean (its
   * standard deviation, for a real map) is at most this. `0` collapses exactly constant
   * maps only; omitted or negative keeps every map. `density` always stays a map.
   */
  constantThreshold?: number;
}

/**
 * Save a loaded (or in-memory built) phantom: returns its files, path -> bytes, the JSON
 * at `jsonName` and its NIfTIs next to it.
 *
 * The saved phantom has no `reslice_to` and no `func`: the maps are written as loaded,
 * already resampled and transformed. One gzip-compressed NIfTI per property
 * (`phantom_density.nii.gz`, `phantom_T1.nii.gz`, `phantom_B1plus_0.nii.gz`, ... for
 * `phantom.json`) stacks the tissues along the 4th dimension in order of their sorted
 * names; bit-identical maps share a sub-volume. Numbers stay numbers in the JSON. Maps
 * keep their element type (float32 or float64, complex64 or complex128). The output is
 * deterministic: the same phantom always gives the same bytes.
 */
export function savePhantom(phantom: Pick<Phantom, "config" | "tissues">, options: SaveOptions = {}): Map<string, Uint8Array> {
  const jsonName = options.jsonName ?? "phantom.json";
  const slash = jsonName.lastIndexOf("/");
  const dir = jsonName.slice(0, slash + 1);
  const base = jsonName.slice(slash + 1);
  const prefix = base.includes(".") ? base.slice(0, base.lastIndexOf(".")) : base;
  if (!prefix) throw new Error(`Invalid jsonName ${JSON.stringify(jsonName)}`);

  const byName = new Map<string, Tissue>();
  for (const tissue of phantom.tissues) {
    if (byName.has(tissue.name)) throw new Error(`Two tissues are named ${JSON.stringify(tissue.name)}`);
    byName.set(tissue.name, tissue);
  }
  const names = [...byName.keys()].sort();
  if (names.length === 0) throw new Error("A phantom needs at least one tissue");

  // Start from the loaded values: numbers are already final, maps are replaced below.
  const tissues: Record<string, TissueConfig> = {};
  for (const name of names) {
    const t = byName.get(name)!;
    const unknown = phantom.config.tissues[name]?.unknown;
    tissues[name] = {
      density: { file: "", index: 0 },
      T1: placeholder(t.T1),
      T2: placeholder(t.T2),
      T2dash: placeholder(t.T2dash),
      ADC: placeholder(t.ADC),
      dB0: placeholder(t.dB0),
      B1tx: t.B1tx.map(placeholder),
      B1rx: t.B1rx.map(placeholder),
      ...(unknown ? { unknown: structuredClone(unknown) } : {}),
    };
  }

  const files = new Map<string, Uint8Array>();
  for (const prop of PROPERTIES) {
    const channels = Math.max(...names.map((n) => prop.channels(byName.get(n)!)));
    for (let channel = 0; channel < channels; channel++) {
      const stem = prop.stem(channel);
      const members: string[] = [];
      for (const name of names) {
        const value = prop.get(byName.get(name)!, channel);
        if (value === undefined || typeof value === "number") continue;
        const constant = prop.key === "density" ? undefined : asConstant(value, options.constantThreshold);
        if (constant === undefined) members.push(name);
        else prop.set(tissues[name], channel, constant);
      }
      if (members.length === 0) continue;

      const volumes = members.map((n) => prop.get(byName.get(n)!, channel) as Volume);
      const [first] = volumes;
      for (const v of volumes) {
        if (v.shape.some((s, i) => s !== first.shape[i]) || JSON.stringify(v.affine) !== JSON.stringify(first.affine)) {
          throw new Error(`${stem}: tissues have different grids, cannot stack them into one NIfTI`);
        }
      }
      const file = `${prefix}_${stem}.nii.gz`;
      const { bytes, slots } = writeNiftiStack(volumes, first.shape, first.affine);
      files.set(dir + file, bytes);
      members.forEach((name, i) => prop.set(tissues[name], channel, { file, index: slots[i] }));
    }
  }

  const { resliceTo: _, tissues: __, ...rest } = phantom.config;
  const config: BiftiPhantom = structuredClone({ ...rest, tissues: {} });
  config.tissues = tissues;
  files.set(jsonName, new TextEncoder().encode(stringifyPhantom(config)));
  return files;
}

/**
 * `savePhantom` as one zip (no compression, the NIfTIs are gzipped already, and fixed
 * timestamps, so the zip is deterministic too). `loadPhantomFromZip` reads it back.
 */
export function savePhantomToZip(phantom: Pick<Phantom, "config" | "tissues">, options: SaveOptions = {}): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  const files = savePhantom(phantom, options);
  for (const name of [...files.keys()].sort()) entries[name] = files.get(name)!;
  return zipSync(entries, { level: 0, mtime: new Date(1980, 0, 1) });
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

/** A number stays; a map is filled in once it has a file. */
function placeholder(value: PropertyValue): PropertyConfig {
  return typeof value === "number" ? value : { file: "", index: 0 };
}

interface Property {
  key: "density" | "T1" | "T2" | "T2dash" | "ADC" | "dB0" | "B1tx" | "B1rx";
  stem: (channel: number) => string;
  channels: (tissue: Tissue) => number;
  get: (tissue: Tissue, channel: number) => PropertyValue | undefined;
  set: (tissue: TissueConfig, channel: number, value: PropertyConfig) => void;
}

function single(key: "T1" | "T2" | "T2dash" | "ADC" | "dB0"): Property {
  return {
    key,
    stem: () => key,
    channels: () => 1,
    get: (t) => t[key],
    set: (t, _, v) => {
      t[key] = v;
    },
  };
}

function multi(key: "B1tx" | "B1rx", stem: string): Property {
  return {
    key,
    stem: (channel) => `${stem}_${channel}`,
    channels: (t) => t[key].length,
    get: (t, channel) => t[key][channel],
    set: (t, channel, v) => {
      t[key][channel] = v;
    },
  };
}

const PROPERTIES: Property[] = [
  {
    key: "density",
    stem: () => "density",
    channels: () => 1,
    get: (t) => t.density,
    set: (t, _, v) => {
      if (typeof v === "number" || !("index" in v)) throw new Error("density must be a map");
      t.density = v;
    },
  },
  single("T1"),
  single("T2"),
  single("T2dash"),
  single("ADC"),
  single("dB0"),
  multi("B1tx", "B1plus"),
  multi("B1rx", "B1minus"),
];

/**
 * The real constant a map can be stored as, or `undefined` if it must stay a map: the real
 * part of its mean, if the RMS deviation from it is at most `threshold`. An exactly
 * constant real map gives its value even at threshold 0.
 */
function asConstant(volume: Volume, threshold: number | undefined): number | undefined {
  if (threshold === undefined || threshold < 0) return undefined;
  const { data, imag } = volume;
  const n = data.length;
  if (n === 0) return undefined;
  const first = data[0];
  let exact = !imag || imag[0] === 0;
  for (let i = 0; exact && i < n; i++) exact = data[i] === first && (!imag || imag[i] === 0);
  if (exact) return first;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += data[i];
  const value = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const re = data[i] - value;
    const im = imag ? imag[i] : 0;
    sq += re * re + im * im;
  }
  return Math.sqrt(sq / n) <= threshold ? value : undefined;
}
