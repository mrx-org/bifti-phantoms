// @mrx-org/bifti - reader for BIfTI MRI simulation phantoms (../../SPEC.md).

export type * from "./types.js";

export { loadPhantom, loadPhantomFromZip, loadFromConfig, normalizePath } from "./loader.js";
export type { FileBytes, FileSource, LoadOptions, ZipLoadOptions } from "./loader.js";

export {
  parsePhantom,
  toPhantomJson,
  stringifyPhantom,
  parseNiftiRef,
  formatNiftiRef,
  isNiftiRef,
  isNiftiMapping,
  referencedFiles,
  defaultWarningHandler,
  UNITS,
  DEFAULT_SCHEMA,
} from "./phantom.js";
export type { ParseOptions, WarningHandler } from "./phantom.js";

export {
  PATIENT_POSITIONS,
  DEFAULT_PATIENT_POSITION,
  isPatientPosition,
  patientToScanner,
  toScannerAffine,
  placedAffine,
  voxelToWorld,
  voxelSize,
} from "./affine.js";

export { parseNifti, niftiVolume } from "./nifti.js";
export type { Nifti } from "./nifti.js";

export {
  loadCatalog,
  loadRegistry,
  flattenPhantoms,
  zenodoRecordId,
  zenodoFileUrl,
  downloadRegistryPhantom,
  loadRegistryPhantom,
  extractFromTar,
  CATALOG_URL,
  REGISTRY_URL,
} from "./registry.js";
export type {
  Catalog,
  Registry,
  Collection,
  PhantomEntry,
  PhantomGroup,
  Author,
  FetchOptions,
  RegistryCache,
  RegistryPhantomOptions,
  DownloadedPhantom,
} from "./registry.js";

export { savePhantom, savePhantomToZip } from "./save.js";
export type { SaveOptions } from "./save.js";

export { writeNifti, writeNiftiStack, niftiHeader, stackType, gzip, crc32 } from "./nifti_write.js";
export type { NiftiWriteOptions, NiftiWriteType } from "./nifti_write.js";

export { parseFunc, applyFunc, volumeStats, FUNC_VARIABLES } from "./func.js";
export type { FuncAst, FuncOperator, FuncVariable, FuncStats } from "./func.js";

export { buildResampler, resamplePlain, resampleWeighted, densityWeight, DEFAULT_MAX_SUBSTEPS } from "./resample.js";
export type { Resampler } from "./resample.js";

import { toScannerAffine } from "./affine.js";
import type { Affine, Phantom, PropertyValue, Volume } from "./types.js";

/** Voxel -> scanner affine of a volume of `phantom` (its RAS+ affine composed with the patient position). */
export function scannerAffine(phantom: Pick<Phantom, "patientPosition">, volume: { affine: Affine }): Affine {
  return toScannerAffine(volume.affine, phantom.patientPosition);
}

/** Whether a property value is a map (as opposed to a uniform number). */
export function isVolume(value: PropertyValue): value is Volume {
  return typeof value !== "number";
}

/**
 * The typed-array buffers of a phantom, for `postMessage(phantom, transfer)` from a Web
 * Worker. Shared arrays are listed once. The phantom is unusable in the sender afterwards.
 */
export function transferables(phantom: Phantom): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  const add = (v: PropertyValue) => {
    if (typeof v === "number") return;
    for (const a of [v.data, v.imag]) if (a && a.buffer instanceof ArrayBuffer) buffers.add(a.buffer);
  };
  for (const t of phantom.tissues) {
    for (const v of [t.density, t.T1, t.T2, t.T2dash, t.ADC, t.dB0, ...t.B1tx, ...t.B1rx]) add(v);
  }
  return [...buffers];
}
