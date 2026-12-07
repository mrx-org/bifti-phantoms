// A small NIfTI-1 reader (../../NIFTI.md): header, affine and sub-volumes, nothing else.
// Gzip-compressed files are detected by their magic bytes, not by the file name.

import { gunzipSync } from "fflate";
import type { Affine, RealArray, Shape3, Volume } from "./types.js";

/** A parsed NIfTI-1 file. Sub-volumes are converted on demand by `niftiVolume`. */
export interface Nifti {
  /** `[nx, ny, nz, nt]`; a 3-D file has `nt = 1`. */
  shape: [number, number, number, number];
  /** Voxel -> world (RAS+, mm), from the sform, else the qform, else the voxel sizes. */
  affine: Affine;
  /** Which transform `affine` came from. */
  affineSource: "sform" | "qform" | "pixdim";
  datatype: number;
  complex: boolean;
  littleEndian: boolean;
  sclSlope: number;
  sclInter: number;
  /** The (decompressed) file, image data starting at `voxOffset`. */
  bytes: Uint8Array;
  voxOffset: number;
}

interface DataType {
  bytes: number;
  complex: boolean;
  /** Read element `i` (a real number, or one component of a complex one). */
  read: (view: DataView, offset: number, littleEndian: boolean) => number;
  /** Element type of the loaded data: Float64 where float32 cannot hold every value. */
  wide: boolean;
}

// NIfTI-1 datatype codes.
const DATA_TYPES: Record<number, DataType> = {
  2: { bytes: 1, complex: false, wide: false, read: (v, o) => v.getUint8(o) }, // uint8
  4: { bytes: 2, complex: false, wide: false, read: (v, o, le) => v.getInt16(o, le) }, // int16
  8: { bytes: 4, complex: false, wide: true, read: (v, o, le) => v.getInt32(o, le) }, // int32
  16: { bytes: 4, complex: false, wide: false, read: (v, o, le) => v.getFloat32(o, le) }, // float32
  32: { bytes: 4, complex: true, wide: false, read: (v, o, le) => v.getFloat32(o, le) }, // complex64
  64: { bytes: 8, complex: false, wide: true, read: (v, o, le) => v.getFloat64(o, le) }, // float64
  256: { bytes: 1, complex: false, wide: false, read: (v, o) => v.getInt8(o) }, // int8
  512: { bytes: 2, complex: false, wide: false, read: (v, o, le) => v.getUint16(o, le) }, // uint16
  768: { bytes: 4, complex: false, wide: true, read: (v, o, le) => v.getUint32(o, le) }, // uint32
  1024: { bytes: 8, complex: false, wide: true, read: (v, o, le) => Number(v.getBigInt64(o, le)) }, // int64
  1280: { bytes: 8, complex: false, wide: true, read: (v, o, le) => Number(v.getBigUint64(o, le)) }, // uint64
  1792: { bytes: 8, complex: true, wide: true, read: (v, o, le) => v.getFloat64(o, le) }, // complex128
};

/** Parse a NIfTI-1 file (`.nii` or `.nii.gz`). `name` only appears in error messages. */
export function parseNifti(input: ArrayBuffer | Uint8Array, name = "NIfTI file"): Nifti {
  let bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = gunzipSync(bytes);
  if (bytes.length < 348) throw new Error(`${name}: too short for a NIfTI-1 header`);

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let le = true;
  const sizeofHdr = view.getInt32(0, true);
  if (sizeofHdr !== 348) {
    if (view.getInt32(0, false) === 348) le = false;
    else if (sizeofHdr === 540 || view.getInt32(0, false) === 540) {
      throw new Error(`${name}: NIfTI-2 is not supported, only NIfTI-1 (see NIFTI.md)`);
    } else throw new Error(`${name}: not a NIfTI-1 file`);
  }
  const magic = String.fromCharCode(bytes[344], bytes[345], bytes[346]);
  if (magic === "ni1") throw new Error(`${name}: a separate .hdr/.img pair is not supported, use a single .nii`);
  if (magic !== "n+1") throw new Error(`${name}: bad NIfTI-1 magic ${JSON.stringify(magic)}`);

  const i16 = (o: number) => view.getInt16(o, le);
  const f32 = (o: number) => view.getFloat32(o, le);

  const ndim = i16(40);
  if (ndim < 1 || ndim > 7) throw new Error(`${name}: invalid dim[0] = ${ndim}`);
  const dims = [1, 2, 3, 4, 5, 6, 7].map((i) => (i <= ndim ? i16(40 + 2 * i) : 1));
  if (dims.some((d) => d < 1)) throw new Error(`${name}: invalid dimensions ${dims.slice(0, ndim).join("x")}`);
  if (dims.slice(4).some((d) => d !== 1)) {
    throw new Error(`${name}: has ${ndim} dimensions, a phantom NIfTI has at most 4 (x, y, z, tissue)`);
  }

  const datatype = i16(70);
  const type = DATA_TYPES[datatype];
  if (!type) throw new Error(`${name}: unsupported NIfTI datatype ${datatype}`);

  const voxOffset = Math.max(352, Math.round(f32(108)));
  let sclSlope = f32(112);
  let sclInter = f32(116);
  if (!Number.isFinite(sclSlope) || sclSlope === 0) {
    // nibabel and the NIfTI standard: no scaling unless the slope is set.
    sclSlope = 1;
    sclInter = 0;
  }
  if (!Number.isFinite(sclInter)) sclInter = 0;

  const shape: [number, number, number, number] = [dims[0], dims[1], dims[2], dims[3]];
  const needed = voxOffset + shape.reduce((a, b) => a * b, 1) * type.bytes * (type.complex ? 2 : 1);
  if (bytes.length < needed) throw new Error(`${name}: truncated, ${bytes.length} of ${needed} bytes`);

  const qformCode = i16(252);
  const sformCode = i16(254);
  const srow = [280, 296, 312].map((o) => [0, 1, 2, 3].map((k) => f32(o + 4 * k)));
  const pixdim = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => f32(76 + 4 * k));
  let affine: Affine;
  let affineSource: Nifti["affineSource"];
  if (sformCode > 0) {
    affine = srow as Affine;
    affineSource = "sform";
  } else if (qformCode > 0) {
    affine = qformAffine(view, le, pixdim);
    affineSource = "qform";
  } else {
    // Method 1 of the NIfTI standard (also what nibabel shows for an unset sform).
    affine = [
      [pixdim[1] || 1, 0, 0, 0],
      [0, pixdim[2] || 1, 0, 0],
      [0, 0, pixdim[3] || 1, 0],
    ];
    affineSource = "pixdim";
  }

  return {
    shape,
    affine,
    affineSource,
    datatype,
    complex: type.complex,
    littleEndian: le,
    sclSlope,
    sclInter,
    bytes,
    voxOffset,
  };
}

/**
 * Sub-volume `index` along the 4th dimension, with `scl_slope`/`scl_inter` applied.
 * Real data comes back as Float32Array (Float64Array for float64 and 32/64-bit integers);
 * complex data additionally fills `imag`.
 */
export function niftiVolume(nifti: Nifti, index: number, name = "NIfTI file"): Volume {
  const [nx, ny, nz, nt] = nifti.shape;
  if (!Number.isInteger(index) || index < 0 || index >= nt) {
    throw new Error(`${name}: index [${index}] is out of range, the file has ${nt} volume(s)`);
  }
  const type = DATA_TYPES[nifti.datatype];
  const n = nx * ny * nz;
  const components = type.complex ? 2 : 1;
  const stride = type.bytes * components;
  const start = nifti.voxOffset + index * n * stride;
  const Array_ = type.wide || nifti.sclSlope !== 1 || nifti.sclInter !== 0 ? Float64Array : Float32Array;
  const data: RealArray = new Array_(n);
  const imag: RealArray | undefined = type.complex ? new Array_(n) : undefined;

  const { bytes } = nifti;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const le = nifti.littleEndian;

  if (nifti.datatype === 16 && le && Array_ === Float32Array && (bytes.byteOffset + start) % 4 === 0) {
    // Fast path for the common case: little-endian float32, aligned - a straight copy.
    data.set(new Float32Array(bytes.buffer, bytes.byteOffset + start, n));
  } else {
    const { read } = type;
    for (let i = 0; i < n; i++) {
      const o = start + i * stride;
      data[i] = read(view, o, le);
      if (imag) imag[i] = read(view, o + type.bytes, le);
    }
  }

  const { sclSlope: slope, sclInter: inter } = nifti;
  if (slope !== 1 || inter !== 0) {
    // Scaling is linear: the intercept only applies to the real part.
    for (let i = 0; i < n; i++) data[i] = data[i] * slope + inter;
    if (imag) for (let i = 0; i < n; i++) imag[i] = imag[i] * slope;
  }

  const volume: Volume = { shape: [nx, ny, nz] as Shape3, affine: nifti.affine.map((r) => [...r]) as Affine, data };
  if (imag) volume.imag = imag;
  return volume;
}

/** The qform (method 2 of the NIfTI standard) as an affine. */
function qformAffine(view: DataView, le: boolean, pixdim: number[]): Affine {
  const f32 = (o: number) => view.getFloat32(o, le);
  const [b, c, d] = [f32(256), f32(260), f32(264)];
  const [qx, qy, qz] = [f32(268), f32(272), f32(276)];
  const a = Math.sqrt(Math.max(0, 1 - (b * b + c * c + d * d)));
  const qfac = pixdim[0] < 0 ? -1 : 1;
  const [dx, dy, dz] = [pixdim[1], pixdim[2], pixdim[3] * qfac];
  const r = [
    [a * a + b * b - c * c - d * d, 2 * (b * c - a * d), 2 * (b * d + a * c)],
    [2 * (b * c + a * d), a * a + c * c - b * b - d * d, 2 * (c * d - a * b)],
    [2 * (b * d - a * c), 2 * (c * d + a * b), a * a + d * d - c * c - b * b],
  ];
  return [
    [r[0][0] * dx, r[0][1] * dy, r[0][2] * dz, qx],
    [r[1][0] * dx, r[1][1] * dy, r[1][2] * dz, qy],
    [r[2][0] * dx, r[2][1] * dy, r[2][2] * dz, qz],
  ];
}
