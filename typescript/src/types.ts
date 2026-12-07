// Shared types: the parsed phantom JSON (`BiftiPhantom`, see ../../JSON.md) and the loaded
// phantom (`Phantom`, its NIfTI data resolved to volumes).
//
// Everything here is plain data - objects, arrays and typed arrays, no classes - so a loaded
// phantom can be posted from a Web Worker with `postMessage` (structured clone), and its
// typed-array buffers can be transferred.

/** Upper 3 rows of a 4x4 voxel -> world (RAS+, mm) affine; the 4th row is `[0, 0, 0, 1]`. */
export type Affine = [
  [number, number, number, number],
  [number, number, number, number],
  [number, number, number, number],
];

/** A 3x3 matrix, row-major. */
export type Matrix3 = [[number, number, number], [number, number, number], [number, number, number]];

/** Voxel counts along the three spatial axes. */
export type Shape3 = [number, number, number];

/** Voxel data. Float64 where the stored type needs it (or after resampling), else Float32. */
export type RealArray = Float32Array | Float64Array;

/**
 * A 3-D map on its grid.
 *
 * Voxel `(x, y, z)` is at `data[x + nx * (y + ny * z)]` - the NIfTI on-disk order (x
 * fastest), *not* the row-major order of the Python/Rust readers. `imag` is only present for
 * complex maps (`B1+`/`B1-` may be complex) and holds the imaginary parts in the same order.
 *
 * Volumes loaded from the same sub-volume of the same file share their `data` array: treat
 * it as read-only, or copy it before writing.
 */
export interface Volume {
  shape: Shape3;
  /** Voxel -> RAS+ (mm) affine of this grid, subject-aligned (see `scannerAffine`). */
  affine: Affine;
  data: RealArray;
  imag?: RealArray;
}

/** A property value after loading: a spatially uniform number, or a map. */
export type PropertyValue = number | Volume;

// ---------------------------------------------------------------------------
// The phantom JSON
// ---------------------------------------------------------------------------

/** `"<file>[<index>]"`: sub-volume `index` along the 4th dimension of a NIfTI file. */
export interface NiftiRef {
  file: string;
  index: number;
}

/** A NIfTI reference with a per-voxel `func` applied (../../JSON.md, "Transformed reference"). */
export interface NiftiMapping {
  file: NiftiRef;
  func: string;
}

/** A property as written in the JSON: a number, a NIfTI reference or a transformed reference. */
export type PropertyConfig = number | NiftiRef | NiftiMapping;

/** One tissue as written in the JSON, with every omitted property set to its default. */
export interface TissueConfig {
  density: NiftiRef;
  T1: PropertyConfig;
  T2: PropertyConfig;
  /** `T2'` in the JSON. */
  T2dash: PropertyConfig;
  ADC: PropertyConfig;
  dB0: PropertyConfig;
  /** `B1+` in the JSON: one entry per transmit channel. */
  B1tx: PropertyConfig[];
  /** `B1-` in the JSON: one entry per receive channel. */
  B1rx: PropertyConfig[];
  /** Fields the spec does not define, kept so that writing the JSON back round-trips them. */
  unknown?: Record<string, unknown>;
}

/** DICOM-style patient position codes (../../NIFTI.md#patient-position). */
export type PatientPosition = "FFS" | "FFP" | "FFDR" | "FFDL" | "HFS" | "HFP" | "HFDR" | "HFDL";

/** `reslice_to`: the grid every NIfTI is resampled onto when loading. */
export interface ResliceTo {
  /** Where the data is sampled (voxel -> RAS+). */
  affine: Affine;
  resolution: Shape3;
  /** Where the resampled grid is placed; omitted means at `affine`. */
  moveTo?: "center" | Affine;
}

export interface PhantomSystem {
  /** Gyromagnetic ratio [MHz/T]. */
  gyro: number;
  /** Main field strength [T]. */
  B0: number;
}

/** The parsed phantom JSON (no NIfTI data). */
export interface BiftiPhantom {
  schema: string;
  units: Record<string, string>;
  system: PhantomSystem;
  /** Omitted in the JSON means `FFS`, the identity. */
  patient?: { position: PatientPosition };
  resliceTo?: ResliceTo;
  /** Tissue name -> definition, in the order of the JSON. */
  tissues: Record<string, TissueConfig>;
  /** Top-level fields the spec does not define, kept so that writing the JSON back round-trips them. */
  unknown?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// The loaded phantom
// ---------------------------------------------------------------------------

/** One tissue with its NIfTI data resolved. Units as in ../../JSON.md. */
export interface Tissue {
  name: string;
  /** Volume fraction, always a map. */
  density: Volume;
  /** [s] */
  T1: PropertyValue;
  /** [s] */
  T2: PropertyValue;
  /** `T2'` [s] */
  T2dash: PropertyValue;
  /** [10^-3 mm^2/s] */
  ADC: PropertyValue;
  /** [Hz] */
  dB0: PropertyValue;
  /** `B1+` [rel], one entry per transmit channel; maps may be complex. */
  B1tx: PropertyValue[];
  /** `B1-` [rel], one entry per receive channel; maps may be complex. */
  B1rx: PropertyValue[];
}

/** A loaded phantom. */
export interface Phantom {
  config: BiftiPhantom;
  /** In the order of the JSON. */
  tissues: Tissue[];
  /**
   * The grid every map is on: `reslice_to` (placed by `move_to`) if the phantom has one,
   * else the first tissue's density grid.
   */
  grid: { shape: Shape3; affine: Affine };
  /** `patient.position`, `FFS` if the JSON has none. */
  patientPosition: PatientPosition;
  /** Phantom RAS+ -> scanner rotation of `patientPosition`: `v_scanner = P v_ras`. */
  scannerMatrix: Matrix3;
}
