// Density-weighted footprint resampling onto a new voxel grid - a port of
// python/bifti/src/bifti/resample.py (see ../../README.md, "Reslicing").
//
// Each output voxel is averaged over the whole source region it covers. Intensive properties
// (T1, T2, dB0, ...) are averaged weighted by the tissue's density, so they do not fade
// towards the zeros outside the FOV or between tissues:
//
//     P_out = sum_j w_j*W_j*P_j / sum_j w_j*W_j    with W = density + eps
//     D_out = sum_j w_j*D_j
//
// Axis-aligned grids factorise into three exact 1-D passes. Oblique grids fall back to
// midpoint quadrature over the output voxel's parallelepiped, which is approximate and warns.
//
// Arrays are in NIfTI order: voxel (x, y, z) at x + nx * (y + ny * z).

import { allClose, invertAffine4, multiply4, toMatrix4, type Matrix4 } from "./affine.js";
import type { WarningHandler } from "./phantom.js";
import type { Affine, RealArray, Shape3 } from "./types.js";

/** Default substep cap per axis for the oblique quadrature. */
export const DEFAULT_MAX_SUBSTEPS = 8;
const AXIS_ALIGNED_TOL = 1e-9;
/** Weights below this (of a footprint summing to 1) are rounding crumbs, not overlap. */
const WEIGHT_EPS = 1e-12;

/** Sparse rows of one axis' resampling matrix: taps (source index, weight) per output index. */
interface AxisRows {
  index: Int32Array[];
  weight: Float64Array[];
}

export type Resampler =
  | { kind: "identity"; srcShape: Shape3; outShape: Shape3 }
  | {
      kind: "separable";
      srcShape: Shape3;
      outShape: Shape3;
      /** Indexed by source axis. */
      rows: AxisRows[];
      /** `srcAxis[a]`: the source axis output axis `a` comes from. */
      srcAxis: number[];
    }
  | {
      kind: "oblique";
      srcShape: Shape3;
      outShape: Shape3;
      /** Output voxel index -> source voxel index. */
      m: Matrix4;
      substeps: Shape3;
      capped: boolean;
    };

/** One axis' resampling rows; output index `i` maps to source coordinate `scale*i + offset`. */
export function axisRows(nOut: number, nSrc: number, scale: number, offset: number): AxisRows {
  const index: Int32Array[] = [];
  const weight: Float64Array[] = [];
  for (let i = 0; i < nOut; i++) {
    const js: number[] = [];
    const ws: number[] = [];
    if (Math.abs(scale) > 1) {
      // Downsampling: exact box weights, the overlap of the footprint with each source voxel.
      const c0 = scale * (i - 0.5) + offset;
      const c1 = scale * (i + 0.5) + offset;
      const lo = Math.min(c0, c1);
      const hi = Math.max(c0, c1);
      const first = Math.max(0, Math.floor(lo - 0.5));
      const last = Math.min(nSrc - 1, Math.ceil(hi + 0.5));
      for (let j = first; j <= last; j++) {
        const w = Math.max(0, Math.min(hi, j + 0.5) - Math.max(lo, j - 0.5)) / Math.abs(scale);
        if (w >= WEIGHT_EPS) {
          js.push(j);
          ws.push(w);
        }
      }
    } else {
      // Not downsampling: two-tap linear interpolation.
      const c = scale * i + offset;
      const j0 = Math.floor(c);
      const f = c - j0;
      for (const [j, w] of [
        [j0, 1 - f],
        [j0 + 1, f],
      ]) {
        if (j >= 0 && j < nSrc && w >= WEIGHT_EPS) {
          js.push(j);
          ws.push(w);
        }
      }
    }
    index.push(Int32Array.from(js));
    weight.push(Float64Array.from(ws));
  }
  return { index, weight };
}

/** `[srcAxis, scale, offset]` per output axis, or `null` for an oblique `m`. */
function decomposeAxisAligned(m: Matrix4): { srcAxis: number[]; scale: number[]; offset: number[] } | null {
  const srcAxis: number[] = [];
  const scale: number[] = [];
  const offset: number[] = [];
  for (let a = 0; a < 3; a++) {
    const col = [m[0][a], m[1][a], m[2][a]];
    const norm = Math.hypot(...col);
    if (norm === 0) return null;
    let s = 0;
    for (let k = 1; k < 3; k++) if (Math.abs(col[k]) > Math.abs(col[s])) s = k;
    if (col.some((v, k) => k !== s && Math.abs(v) > AXIS_ALIGNED_TOL * norm)) return null;
    srcAxis.push(s);
    scale.push(col[s]);
    offset.push(m[s][3]);
  }
  if ([...srcAxis].sort().join() !== "0,1,2") return null;
  return { srcAxis, scale, offset };
}

/** Precompute the resampling from a source grid onto a target grid. */
export function buildResampler(
  srcAffine: Affine,
  srcShape: Shape3,
  dstAffine: Affine,
  dstShape: Shape3,
  options: { maxSubsteps?: number; onWarning?: WarningHandler } = {},
): Resampler {
  const maxSubsteps = options.maxSubsteps ?? DEFAULT_MAX_SUBSTEPS;
  const src = toMatrix4(srcAffine);
  const dst = toMatrix4(dstAffine);
  if (srcShape.every((n, i) => n === dstShape[i]) && allClose(src, dst)) {
    return { kind: "identity", srcShape: [...srcShape], outShape: [...dstShape] };
  }

  const m = multiply4(invertAffine4(src), dst);
  const decomposed = decomposeAxisAligned(m);
  if (decomposed === null) {
    const substeps: number[] = [];
    let capped = false;
    for (let a = 0; a < 3; a++) {
      const span = Math.hypot(m[0][a], m[1][a], m[2][a]);
      const needed = span <= 1 ? 1 : Math.ceil(span);
      substeps.push(span <= 1 ? 1 : Math.min(maxSubsteps, needed));
      capped ||= needed > maxSubsteps;
    }
    const samples = substeps.join("x");
    options.onWarning?.(
      capped
        ? `reslice_to is oblique to the source grid, and its voxels span more source voxels than max_substeps=${maxSubsteps} samples: the midpoint quadrature (${samples} samples per voxel) is under-sampled and may alias. Raise maxSubsteps, or align the target grid with the source axes for the exact separable average`
        : `reslice_to is oblique to the source grid, so each output voxel is averaged by midpoint quadrature (${samples} samples per voxel, one per source voxel spanned) instead of the exact separable box average; align the target grid with the source axes for an exact result`,
    );
    return { kind: "oblique", srcShape: [...srcShape], outShape: [...dstShape], m, substeps: substeps as Shape3, capped };
  }

  const { srcAxis, scale, offset } = decomposed;
  const rows: AxisRows[] = new Array(3);
  for (let a = 0; a < 3; a++) {
    const s = srcAxis[a];
    rows[s] = axisRows(dstShape[a], srcShape[s], scale[a], offset[a]);
  }
  return { kind: "separable", srcShape: [...srcShape], outShape: [...dstShape], rows, srcAxis };
}

/** `sum_j w_j * x_j` per output voxel. Identity returns the input as is. */
export function contract(r: Resampler, vol: ArrayLike<number>): RealArray {
  if (r.kind === "identity") return vol instanceof Float32Array || vol instanceof Float64Array ? vol : Float64Array.from(vol);
  if (r.kind === "oblique") return contractOblique(r, vol);

  // Contract one source axis at a time; the axis keeps its position, its length changes.
  let shape: number[] = [...r.srcShape];
  let cur: ArrayLike<number> = vol;
  for (let s = 0; s < 3; s++) {
    const rows = r.rows[s];
    const nOut = rows.index.length;
    const outShape = [...shape];
    outShape[s] = nOut;
    const strideIn = s === 0 ? 1 : s === 1 ? shape[0] : shape[0] * shape[1];
    const strideOut = s === 0 ? 1 : s === 1 ? outShape[0] : outShape[0] * outShape[1];
    const out = new Float64Array(outShape[0] * outShape[1] * outShape[2]);
    // Iterate over the other two axes as an "outer" (above s) and "inner" (below s) block.
    const inner = strideIn; // product of axes below s (same for in and out)
    const outer = s === 2 ? 1 : s === 1 ? shape[2] : shape[1] * shape[2];
    const blockIn = strideIn * shape[s];
    const blockOut = strideOut * nOut;
    for (let o = 0; o < outer; o++) {
      for (let k = 0; k < nOut; k++) {
        const idx = rows.index[k];
        const w = rows.weight[k];
        const outBase = o * blockOut + k * strideOut;
        for (let t = 0; t < idx.length; t++) {
          const inBase = o * blockIn + idx[t] * strideIn;
          const wt = w[t];
          for (let i = 0; i < inner; i++) out[outBase + i] += wt * cur[inBase + i];
        }
      }
    }
    cur = out;
    shape = outShape;
  }

  const { srcAxis, outShape } = r;
  if (srcAxis[0] === 0 && srcAxis[1] === 1 && srcAxis[2] === 2) return cur as Float64Array;
  // Still indexed by source-axis position: put it into output order.
  const strides = [1, shape[0], shape[0] * shape[1]];
  const sa = srcAxis.map((s) => strides[s]);
  const out = new Float64Array(outShape[0] * outShape[1] * outShape[2]);
  let p = 0;
  for (let z = 0; z < outShape[2]; z++) {
    for (let y = 0; y < outShape[1]; y++) {
      for (let x = 0; x < outShape[0]; x++) out[p++] = cur[x * sa[0] + y * sa[1] + z * sa[2]];
    }
  }
  return out;
}

function contractOblique(r: Extract<Resampler, { kind: "oblique" }>, vol: ArrayLike<number>): Float64Array {
  const { m, substeps, outShape, srcShape } = r;
  const [nx, ny, nz] = outShape;
  const [sx, sy, sz] = srcShape;
  const offsets = (n: number) => Array.from({ length: n }, (_, k) => -0.5 + (k + 0.5) / n);
  const [ox, oy, oz] = substeps.map(offsets);
  const count = substeps[0] * substeps[1] * substeps[2];
  const out = new Float64Array(nx * ny * nz);

  const sample = (c0: number, c1: number, c2: number): number => {
    const b0 = Math.floor(c0);
    const b1 = Math.floor(c1);
    const b2 = Math.floor(c2);
    const f0 = c0 - b0;
    const f1 = c1 - b1;
    const f2 = c2 - b2;
    let acc = 0;
    for (let dz = 0; dz < 2; dz++) {
      const k = b2 + dz;
      if (k < 0 || k >= sz) continue;
      const wz = dz ? f2 : 1 - f2;
      for (let dy = 0; dy < 2; dy++) {
        const j = b1 + dy;
        if (j < 0 || j >= sy) continue;
        const wy = dy ? f1 : 1 - f1;
        for (let dx = 0; dx < 2; dx++) {
          const i = b0 + dx;
          if (i < 0 || i >= sx) continue;
          const wx = dx ? f0 : 1 - f0;
          acc += wx * wy * wz * vol[i + sx * (j + sy * k)];
        }
      }
    }
    return acc;
  };

  let p = 0;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        let acc = 0;
        for (const dx of ox) {
          for (const dy of oy) {
            for (const dz of oz) {
              const px = x + dx;
              const py = y + dy;
              const pz = z + dz;
              acc += sample(
                m[0][0] * px + m[0][1] * py + m[0][2] * pz + m[0][3],
                m[1][0] * px + m[1][1] * py + m[1][2] * pz + m[1][3],
                m[2][0] * px + m[2][1] * py + m[2][2] * pz + m[2][3],
              );
            }
          }
        }
        out[p++] = acc / count;
      }
    }
  }
  return out;
}

/** `density + eps`, the weight intensive properties are averaged by. */
export function densityWeight(density: ArrayLike<number>): Float64Array {
  let peak = -Infinity;
  for (let i = 0; i < density.length; i++) if (density[i] > peak) peak = density[i];
  const eps = peak > 0 ? 1e-6 * peak : 1;
  const w = new Float64Array(density.length);
  for (let i = 0; i < density.length; i++) w[i] = density[i] + eps;
  return w;
}

/** Unweighted footprint average: the rule for `density`, which is extensive. */
export function resamplePlain(r: Resampler, data: ArrayLike<number>): RealArray {
  return contract(r, data);
}

/**
 * Density-weighted footprint average: the rule for intensive properties. `weightSum` is
 * `contract(r, weight)`. Where it is not positive (no in-bounds tap) the result is 0.
 */
export function resampleWeighted(
  r: Resampler,
  data: ArrayLike<number>,
  weight: ArrayLike<number>,
  weightSum: ArrayLike<number>,
): RealArray {
  if (r.kind === "identity") return contract(r, data);
  const prod = new Float64Array(data.length);
  for (let i = 0; i < data.length; i++) prod[i] = data[i] * weight[i];
  const num = contract(r, prod);
  const out = new Float64Array(num.length);
  for (let i = 0; i < num.length; i++) out[i] = weightSum[i] > 0 ? num[i] / weightSum[i] : 0;
  return out;
}
