// Affines and patient position (../../NIFTI.md#patient-position, ../../JSON.md -> reslice_to).

import type { Affine, Matrix3, PatientPosition, ResliceTo } from "./types.js";

/**
 * Phantom RAS+ -> scanner rotation of each patient position: `v_scanner = P v_ras`.
 * The scanner frame is right-handed, Z along B0 out of the bore, Y up, which makes FFS
 * the identity.
 */
export const PATIENT_POSITIONS: Readonly<Record<PatientPosition, Matrix3>> = {
  // feet first
  FFS: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  FFP: [[-1, 0, 0], [0, -1, 0], [0, 0, 1]],
  FFDR: [[0, 1, 0], [-1, 0, 0], [0, 0, 1]],
  FFDL: [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
  // head first
  HFS: [[-1, 0, 0], [0, 1, 0], [0, 0, -1]],
  HFP: [[1, 0, 0], [0, -1, 0], [0, 0, -1]],
  HFDR: [[0, -1, 0], [-1, 0, 0], [0, 0, -1]],
  HFDL: [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
};

/** A phantom without a patient position is not transformed: feet first supine. */
export const DEFAULT_PATIENT_POSITION: PatientPosition = "FFS";

export function isPatientPosition(value: unknown): value is PatientPosition {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PATIENT_POSITIONS, value);
}

/** The 3x3 phantom-RAS+ -> scanner rotation of a position; `undefined` means FFS. */
export function patientToScanner(position?: PatientPosition | string): Matrix3 {
  const code = position ?? DEFAULT_PATIENT_POSITION;
  if (!isPatientPosition(code)) {
    throw new Error(
      `Unknown patient position ${JSON.stringify(code)}, expected one of ${Object.keys(PATIENT_POSITIONS).sort().join(", ")}`,
    );
  }
  return PATIENT_POSITIONS[code].map((row) => [...row]) as Matrix3;
}

/**
 * Compose a voxel -> RAS+ affine with a patient position: voxel -> scanner coordinates.
 * `undefined` is FFS and returns a copy of `affine`.
 */
export function toScannerAffine(affine: Affine, position?: PatientPosition | string): Affine {
  const p = patientToScanner(position);
  const out = [0, 1, 2].map((i) =>
    [0, 1, 2, 3].map((j) => p[i][0] * affine[0][j] + p[i][1] * affine[1][j] + p[i][2] * affine[2][j]),
  );
  return out as Affine;
}

/** The voxel -> RAS+ affine of a `reslice_to` grid after `move_to`. */
export function placedAffine(resliceTo: ResliceTo): Affine {
  const { moveTo } = resliceTo;
  if (moveTo === undefined) return copyAffine(resliceTo.affine);
  if (moveTo === "center") {
    const affine = copyAffine(resliceTo.affine);
    const center = resliceTo.resolution.map((n) => Math.floor(n / 2));
    for (const row of affine) {
      row[3] = -(row[0] * center[0] + row[1] * center[1] + row[2] * center[2]);
    }
    return affine;
  }
  return copyAffine(moveTo);
}

export function copyAffine(affine: Affine): Affine {
  return affine.map((row) => [...row]) as Affine;
}

/** Map a voxel index (may be fractional) to world coordinates. */
export function voxelToWorld(affine: Affine, ijk: readonly [number, number, number]): [number, number, number] {
  const [i, j, k] = ijk;
  return [0, 1, 2].map((r) => affine[r][0] * i + affine[r][1] * j + affine[r][2] * k + affine[r][3]) as [
    number,
    number,
    number,
  ];
}

/** Length of each voxel axis (the columns of the 3x3 part). */
export function voxelSize(affine: Affine): [number, number, number] {
  return [0, 1, 2].map((j) => Math.hypot(affine[0][j], affine[1][j], affine[2][j])) as [number, number, number];
}

// ---------------------------------------------------------------------------
// 4x4 helpers for the resampler
// ---------------------------------------------------------------------------

/** A 4x4 matrix as 4 rows. */
export type Matrix4 = number[][];

export function toMatrix4(affine: Affine): Matrix4 {
  return [...affine.map((row) => [...row]), [0, 0, 0, 1]];
}

export function multiply4(a: Matrix4, b: Matrix4): Matrix4 {
  return [0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j) => a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j] + a[i][3] * b[3][j]));
}

/** Inverse of an affine 4x4 (last row `[0, 0, 0, 1]`). */
export function invertAffine4(m: Matrix4): Matrix4 {
  const [a, b, c] = m[0];
  const [d, e, f] = m[1];
  const [g, h, i] = m[2];
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (det === 0 || !Number.isFinite(det)) throw new Error("affine is singular");
  const inv = [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
  const t = [m[0][3], m[1][3], m[2][3]];
  return [
    ...inv.map((row) => [...row, -(row[0] * t[0] + row[1] * t[1] + row[2] * t[2])]),
    [0, 0, 0, 1],
  ];
}

/** `numpy.allclose` with its default tolerances. */
export function allClose(a: number[][], b: number[][]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].length !== b[i].length) return false;
    for (let j = 0; j < a[i].length; j++) {
      if (!(Math.abs(a[i][j] - b[i][j]) <= 1e-8 + 1e-5 * Math.abs(b[i][j]))) return false;
    }
  }
  return true;
}
