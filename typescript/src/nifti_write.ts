// A deterministic NIfTI-1 writer: the same headers as the Python, Rust, Julia and MATLAB
// writers (sform only, little-endian, no extensions), so a saved phantom folder can be
// hashed. Gzip output carries no timestamp or file name.

import { deflateSync } from "fflate";
import type { Affine, Shape3, Volume } from "./types.js";

const HEADER_SIZE = 348;
/** Header plus the 4-byte (empty) extension flag. */
const VOX_OFFSET = 352;
const GZIP_LEVEL = 6;

/** NIfTI-1 datatypes the writer produces. */
export type NiftiWriteType = "float32" | "float64" | "complex64" | "complex128";

const TYPES: Record<NiftiWriteType, { code: number; bitpix: number; bytes: number; complex: boolean }> = {
  float32: { code: 16, bitpix: 32, bytes: 4, complex: false },
  float64: { code: 64, bitpix: 64, bytes: 8, complex: false },
  complex64: { code: 32, bitpix: 64, bytes: 4, complex: true },
  complex128: { code: 1792, bitpix: 128, bytes: 8, complex: true },
};

/** One 3-D volume to write: real data, plus `imag` for a complex one. */
type VolumeData = Pick<Volume, "data" | "imag">;

export interface NiftiWriteOptions {
  /** Gzip-compress the file (`.nii.gz`); default `true`. */
  gzip?: boolean;
}

/**
 * The element type a stack of volumes is stored as: the volumes' own type if they all
 * agree (Float32Array -> float32, with `imag` -> complex64, ...), else float64, or
 * complex128 if any of them is complex.
 */
export function stackType(volumes: readonly VolumeData[]): NiftiWriteType {
  const types = new Set(
    volumes.map((v) => {
      const wide = v.data instanceof Float64Array || (v.imag !== undefined && v.imag instanceof Float64Array);
      if (v.imag) return wide ? "complex128" : "complex64";
      return wide ? "float64" : "float32";
    }),
  );
  if (types.size === 1) return [...types][0];
  return [...types].some((t) => t.startsWith("complex")) ? "complex128" : "float64";
}

/**
 * The 352 bytes before the voxel data. Orientation is stored in the sform only
 * (`sform_code = 2`, `qform_code = 0`), as NIFTI.md requires.
 */
export function niftiHeader(shape: Shape3, volumes: number, affine: Affine, type: NiftiWriteType): Uint8Array {
  const { code, bitpix } = TYPES[type];
  const header = new Uint8Array(VOX_OFFSET);
  const v = new DataView(header.buffer);
  v.setInt32(0, HEADER_SIZE, true);
  [4, ...shape, volumes, 1, 1, 1].forEach((d, i) => v.setInt16(40 + 2 * i, d, true));
  v.setInt16(70, code, true);
  v.setInt16(72, bitpix, true);
  // Voxel sizes as numpy.linalg.norm computes them, so the float32 rounding matches.
  const sizes = [0, 1, 2].map((j) => Math.sqrt(affine[0][j] * affine[0][j] + affine[1][j] * affine[1][j] + affine[2][j] * affine[2][j]));
  [1, ...sizes, 1].forEach((p, i) => v.setFloat32(76 + 4 * i, p, true));
  v.setFloat32(108, VOX_OFFSET, true); // vox_offset
  v.setFloat32(112, 1, true); // scl_slope
  header[123] = 2; // xyzt_units: millimetres
  v.setInt16(252, 0, true); // qform_code
  v.setInt16(254, 2, true); // sform_code
  affine.forEach((row, r) => row.forEach((x, k) => v.setFloat32(280 + 16 * r + 4 * k, x, true)));
  header.set([0x6e, 0x2b, 0x31, 0], 344); // "n+1\0"
  return header;
}

/**
 * Write 3-D volumes of one shape and affine as one 4-D NIfTI-1 file. Volumes whose stored
 * bytes are identical share a sub-volume; `slots[i]` is the 4th-dimension index of
 * `volumes[i]`. Voxels are in NIfTI order (x fastest), as `Volume.data` holds them.
 */
export function writeNiftiStack(
  volumes: readonly VolumeData[],
  shape: Shape3,
  affine: Affine,
  options: NiftiWriteOptions = {},
): { bytes: Uint8Array; slots: number[] } {
  if (volumes.length === 0) throw new Error("no volumes to write");
  const n = shape[0] * shape[1] * shape[2];
  for (const v of volumes) {
    if (v.data.length !== n || (v.imag && v.imag.length !== n)) {
      throw new Error(`a volume has ${v.data.length} voxels, the shape ${shape.join("x")} needs ${n}`);
    }
  }
  const type = stackType(volumes);

  const stored: Uint8Array[] = [];
  const byHash = new Map<number, number[]>();
  const slots = volumes.map((volume) => {
    const bytes = encode(volume, type);
    const hash = crc32(bytes);
    const candidates = byHash.get(hash) ?? [];
    const same = candidates.find((slot) => equalBytes(stored[slot], bytes));
    if (same !== undefined) return same;
    stored.push(bytes);
    byHash.set(hash, [...candidates, stored.length - 1]);
    return stored.length - 1;
  });

  const header = niftiHeader(shape, stored.length, affine, type);
  const blob = new Uint8Array(header.length + stored.reduce((a, b) => a + b.length, 0));
  blob.set(header, 0);
  let offset = header.length;
  for (const bytes of stored) {
    blob.set(bytes, offset);
    offset += bytes.length;
  }
  return { bytes: options.gzip === false ? blob : gzip(blob), slots };
}

/** Write one 3-D volume as a NIfTI-1 file with a singleton 4th dimension. */
export function writeNifti(
  volume: Volume,
  options: NiftiWriteOptions = {},
): Uint8Array {
  return writeNiftiStack([volume], volume.shape, volume.affine, options).bytes;
}

/**
 * Gzip with a fixed header: no file name, mtime 0, OS "unknown" (255), as the other
 * writers produce it. The compressed bytes still depend on the deflate implementation.
 */
export function gzip(data: Uint8Array): Uint8Array {
  const deflated = deflateSync(data, { level: GZIP_LEVEL });
  const out = new Uint8Array(10 + deflated.length + 8);
  out.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255], 0);
  out.set(deflated, 10);
  const tail = new DataView(out.buffer, 10 + deflated.length);
  tail.setUint32(0, crc32(data), true);
  tail.setUint32(4, data.length >>> 0, true);
  return out;
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** The little-endian bytes of one volume as `type`; complex values interleaved. */
function encode(volume: VolumeData, type: NiftiWriteType): Uint8Array {
  const { bytes, complex } = TYPES[type];
  const n = volume.data.length;
  const Out = bytes === 4 ? Float32Array : Float64Array;
  let values: Float32Array | Float64Array;
  if (!complex) {
    values = volume.data instanceof Out ? volume.data : Out.from(volume.data);
  } else {
    values = new Out(2 * n);
    const { data, imag } = volume;
    for (let i = 0; i < n; i++) {
      values[2 * i] = data[i];
      values[2 * i + 1] = imag ? imag[i] : 0;
    }
  }
  if (LITTLE_ENDIAN) return new Uint8Array(values.buffer.slice(values.byteOffset, values.byteOffset + values.byteLength));
  const out = new Uint8Array(values.length * bytes);
  const view = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) {
    if (bytes === 4) view.setFloat32(4 * i, values[i], true);
    else view.setFloat64(8 * i, values[i], true);
  }
  return out;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE), as gzip and zip use it. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
