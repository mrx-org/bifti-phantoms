// Parsing the phantom JSON (../../JSON.md) into a `BiftiPhantom`. No NIfTI I/O here.

import { isPatientPosition, PATIENT_POSITIONS, voxelSize } from "./affine.js";
import type {
  Affine,
  BiftiPhantom,
  NiftiMapping,
  NiftiRef,
  PropertyConfig,
  ResliceTo,
  Shape3,
  TissueConfig,
} from "./types.js";

/** Receives every warning (unknown fields, ignored data, approximate resampling). */
export type WarningHandler = (message: string) => void;

export const defaultWarningHandler: WarningHandler = (message) => console.warn(`bifti: ${message}`);

/** The `units` object every phantom must carry verbatim. */
export const UNITS: Readonly<Record<string, string>> = {
  gyro: "MHz/T",
  B0: "T",
  T1: "s",
  T2: "s",
  "T2'": "s",
  ADC: "10^-3 mm^2/s",
  dB0: "Hz",
  "B1+": "rel",
  "B1-": "rel",
};

export const DEFAULT_SCHEMA =
  "https://raw.githubusercontent.com/mrx-org/bifti-phantoms/refs/heads/main/bifti-phantom-v1.schema.json";

const PHANTOM_KEYS = ["$schema", "units", "system", "patient", "reslice_to", "tissues"];
const TISSUE_KEYS = ["density", "T1", "T2", "T2'", "ADC", "dB0", "B1+", "B1-"];

const SCHEMA_RE = /(nifti|bifti)-phantom-v1(\.[^/]*)?$/;
const REF_RE = /^(.+?)\[(\d+)\]$/;

export interface ParseOptions {
  onWarning?: WarningHandler;
}

/** Parse a phantom JSON (its text or the already parsed object). Throws on invalid input. */
export function parsePhantom(json: string | unknown, options: ParseOptions = {}): BiftiPhantom {
  const warn = options.onWarning ?? defaultWarningHandler;
  const config = typeof json === "string" ? (JSON.parse(json) as unknown) : json;
  const root = asObject(config, "the phantom");

  const schema = root["$schema"];
  if (typeof schema !== "string" || !SCHEMA_RE.test(schema)) {
    throw new Error(`Unsupported $schema: ${JSON.stringify(schema)}`);
  }
  const unknown = warnUnknown(warn, "the phantom", root, PHANTOM_KEYS);

  const units = asObject(root["units"], "units");
  const sameUnits =
    Object.keys(units).length === Object.keys(UNITS).length &&
    Object.entries(UNITS).every(([key, unit]) => units[key] === unit);
  if (!sameUnits) {
    throw new Error(`Only the default units are supported: ${JSON.stringify(UNITS)}`);
  }

  const systemObj = asObject(root["system"], "system");
  warnUnknown(warn, "system", systemObj, ["gyro", "B0"]);
  const system = { gyro: asNumber(systemObj["gyro"], "system.gyro"), B0: asNumber(systemObj["B0"], "system.B0") };

  const phantom: BiftiPhantom = { schema, units: { ...UNITS }, system, tissues: {} };
  if (unknown) phantom.unknown = unknown;

  if (root["patient"] !== undefined) {
    const patient = asObject(root["patient"], "patient");
    warnUnknown(warn, "patient", patient, ["position"]);
    const position = patient["position"];
    if (!isPatientPosition(position)) {
      throw new Error(
        `Unknown patient position ${JSON.stringify(position)}, expected one of ${Object.keys(PATIENT_POSITIONS).sort().join(", ")}`,
      );
    }
    phantom.patient = { position };
  }

  if (root["reslice_to"] !== undefined) {
    phantom.resliceTo = parseResliceTo(root["reslice_to"], warn);
  }

  const tissues = asObject(root["tissues"], "tissues");
  const names = Object.keys(tissues);
  if (names.length === 0) throw new Error("A phantom needs at least one tissue");
  for (const name of names) {
    phantom.tissues[name] = parseTissue(tissues[name], `tissue ${JSON.stringify(name)}`, warn);
  }
  return phantom;
}

/** Parse a `"<file>[<index>]"` reference. */
export function parseNiftiRef(ref: unknown, where = "a NIfTI reference"): NiftiRef {
  if (typeof ref !== "string") throw new Error(`${where} must be a string "<file>[<index>]", got ${JSON.stringify(ref)}`);
  const m = REF_RE.exec(ref);
  if (!m) throw new Error(`Invalid NIfTI reference ${JSON.stringify(ref)} in ${where}, expected "<file>[<index>]"`);
  return { file: m[1], index: Number.parseInt(m[2], 10) };
}

/** The `"<file>[<index>]"` string of a reference. */
export function formatNiftiRef(ref: NiftiRef): string {
  return `${ref.file}[${ref.index}]`;
}

export function isNiftiRef(value: unknown): value is NiftiRef {
  return typeof value === "object" && value !== null && "index" in value && typeof (value as NiftiRef).file === "string";
}

export function isNiftiMapping(value: unknown): value is NiftiMapping {
  return typeof value === "object" && value !== null && "func" in value && isNiftiRef((value as NiftiMapping).file);
}

/** Every NIfTI file a phantom references, in order of first use. */
export function referencedFiles(phantom: BiftiPhantom): string[] {
  const files = new Set<string>();
  const add = (prop: PropertyConfig) => {
    if (isNiftiRef(prop)) files.add(prop.file);
    else if (isNiftiMapping(prop)) files.add(prop.file.file);
  };
  for (const tissue of Object.values(phantom.tissues)) {
    files.add(tissue.density.file);
    for (const prop of [tissue.T1, tissue.T2, tissue.T2dash, tissue.ADC, tissue.dB0, ...tissue.B1tx, ...tissue.B1rx]) {
      add(prop);
    }
  }
  return [...files];
}

/**
 * The phantom JSON of a `BiftiPhantom`, as a plain object: the inverse of `parsePhantom`.
 * Properties at their default are left out, unknown fields are written back after the
 * known ones. Throws if a value cannot be written to JSON (`NaN`, or an infinite value
 * where the default is not infinite).
 */
export function toPhantomJson(phantom: BiftiPhantom): Record<string, unknown> {
  const json: Record<string, unknown> = {
    $schema: phantom.schema,
    units: { ...phantom.units },
    system: { gyro: finite(phantom.system.gyro, "system.gyro"), B0: finite(phantom.system.B0, "system.B0") },
  };
  if (phantom.patient) json.patient = { position: phantom.patient.position };
  if (phantom.resliceTo) {
    const { affine, resolution, moveTo } = phantom.resliceTo;
    const reslice: Record<string, unknown> = { affine: affineJson(affine, "reslice_to.affine"), resolution: [...resolution] };
    if (moveTo !== undefined) reslice.move_to = moveTo === "center" ? "center" : affineJson(moveTo, "reslice_to.move_to");
    json.reslice_to = reslice;
  }
  const tissues: Record<string, unknown> = {};
  for (const [name, tissue] of Object.entries(phantom.tissues)) {
    tissues[name] = tissueJson(tissue, `tissue ${JSON.stringify(name)}`);
  }
  json.tissues = tissues;
  return withUnknown(json, phantom.unknown);
}

/** The phantom JSON of a `BiftiPhantom` as text (2-space indent, trailing newline). */
export function stringifyPhantom(phantom: BiftiPhantom): string {
  return JSON.stringify(toPhantomJson(phantom), null, 2) + "\n";
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function parseTissue(value: unknown, where: string, warn: WarningHandler): TissueConfig {
  const t = asObject(value, where);
  const unknown = warnUnknown(warn, where, t, TISSUE_KEYS);
  const prop = (key: string, fallback: number) =>
    t[key] === undefined ? fallback : parseProperty(t[key], `${where}.${key}`, warn);
  const channels = (key: string): PropertyConfig[] => {
    const list = t[key];
    if (list === undefined) return [1];
    if (!Array.isArray(list)) throw new Error(`${where}.${key} must be an array (one entry per channel)`);
    return list.map((ch, i) => parseProperty(ch, `${where}.${key}[${i}]`, warn));
  };
  const tissue: TissueConfig = {
    density: parseNiftiRef(t["density"], `${where}.density`),
    T1: prop("T1", Infinity),
    T2: prop("T2", Infinity),
    T2dash: prop("T2'", Infinity),
    ADC: prop("ADC", 0),
    dB0: prop("dB0", 0),
    B1tx: channels("B1+"),
    B1rx: channels("B1-"),
  };
  if (unknown) tissue.unknown = unknown;
  return tissue;
}

function parseProperty(value: unknown, where: string, warn: WarningHandler): PropertyConfig {
  if (typeof value === "number") return value;
  if (typeof value === "string") return parseNiftiRef(value, where);
  const obj = asObject(value, where);
  warnUnknown(warn, `${where} (a transformed reference)`, obj, ["file", "func"]);
  const func = obj["func"];
  if (typeof func !== "string") throw new Error(`${where}.func must be a string`);
  return { file: parseNiftiRef(obj["file"], `${where}.file`), func };
}

function parseResliceTo(value: unknown, warn: WarningHandler): ResliceTo {
  const r = asObject(value, "reslice_to");
  warnUnknown(warn, "reslice_to", r, ["affine", "resolution", "move_to"]);
  const affine = parseAffine(r["affine"], "reslice_to.affine");
  const res = r["resolution"];
  if (!Array.isArray(res) || res.length !== 3 || !res.every((n) => Number.isInteger(n) && n >= 1)) {
    throw new Error("reslice_to.resolution must be 3 integers >= 1");
  }
  const resliceTo: ResliceTo = { affine, resolution: [...res] as Shape3 };
  const moveTo = r["move_to"];
  if (moveTo === undefined || moveTo === null) return resliceTo;
  if (moveTo === "center") {
    resliceTo.moveTo = "center";
    return resliceTo;
  }
  if (typeof moveTo === "string") {
    throw new Error(`reslice_to.move_to must be 'center' or an affine, got ${JSON.stringify(moveTo)}`);
  }
  resliceTo.moveTo = parseAffine(moveTo, "reslice_to.move_to");
  const sampled = voxelSize(affine);
  const placed = voxelSize(resliceTo.moveTo);
  if (sampled.some((s, i) => Math.abs(placed[i] - s) > 1e-3 * Math.max(Math.abs(s), 1e-12))) {
    warn(
      `reslice_to.move_to has voxel size [${placed.join(", ")}], but the data is resliced with voxel size [${sampled.join(", ")}]: the phantom will be stretched`,
    );
  }
  return resliceTo;
}

/** A 3x4 (or 4x4, last row dropped) affine. */
function parseAffine(value: unknown, where: string): Affine {
  if (
    !Array.isArray(value) ||
    (value.length !== 3 && value.length !== 4) ||
    !value.every((row) => Array.isArray(row) && row.length === 4 && row.every((v) => typeof v === "number"))
  ) {
    throw new Error(`${where} must be a 3x4 or 4x4 affine`);
  }
  return (value as number[][]).slice(0, 3).map((row) => [...row]) as Affine;
}

function asObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${where} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asNumber(value: unknown, where: string): number {
  if (typeof value !== "number") throw new Error(`${where} must be a number`);
  return value;
}

function tissueJson(tissue: TissueConfig, where: string): Record<string, unknown> {
  const json: Record<string, unknown> = { density: formatNiftiRef(tissue.density) };
  const props: [string, PropertyConfig, number][] = [
    ["T1", tissue.T1, Infinity],
    ["T2", tissue.T2, Infinity],
    ["T2'", tissue.T2dash, Infinity],
    ["ADC", tissue.ADC, 0],
    ["dB0", tissue.dB0, 0],
  ];
  for (const [key, prop, fallback] of props) {
    if (prop !== fallback) json[key] = propertyJson(prop, `${where}.${key}`);
  }
  for (const [key, channels] of [["B1+", tissue.B1tx], ["B1-", tissue.B1rx]] as const) {
    if (!(channels.length === 1 && channels[0] === 1)) {
      json[key] = channels.map((ch, i) => propertyJson(ch, `${where}.${key}[${i}]`));
    }
  }
  return withUnknown(json, tissue.unknown);
}

function propertyJson(prop: PropertyConfig, where: string): unknown {
  if (typeof prop === "number") return finite(prop, where);
  if (isNiftiRef(prop)) return formatNiftiRef(prop);
  return { file: formatNiftiRef(prop.file), func: prop.func };
}

function affineJson(affine: Affine, where: string): number[][] {
  return affine.map((row) => row.map((v) => finite(v, where)));
}

function finite(value: number, where: string): number {
  if (!Number.isFinite(value)) throw new Error(`${where} is ${value}, which JSON cannot hold`);
  return value;
}

/** `json` followed by the unknown fields that do not collide with a known one. */
function withUnknown(json: Record<string, unknown>, unknown: Record<string, unknown> | undefined): Record<string, unknown> {
  for (const [key, value] of Object.entries(unknown ?? {})) {
    if (!(key in json)) json[key] = structuredClone(value);
  }
  return json;
}

/** Warn about every key of `obj` not in `known`; returns those fields, if any. */
function warnUnknown(
  warn: WarningHandler,
  where: string,
  obj: Record<string, unknown>,
  known: readonly string[],
): Record<string, unknown> | undefined {
  let unknown: Record<string, unknown> | undefined;
  for (const key of Object.keys(obj)) {
    if (known.includes(key)) continue;
    warn(`Ignoring unknown field ${JSON.stringify(key)} in ${where}`);
    (unknown ??= {})[key] = structuredClone(obj[key]);
  }
  return unknown;
}
