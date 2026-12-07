import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The example phantoms shared by every implementation. */
export const DATA = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../python/bifti/examples/data");

export function readJson(name: string): string {
  return readFileSync(join(DATA, name), "utf8");
}

/** Every NIfTI next to the examples, as the `files` argument of `loadPhantom`. */
export function dataFiles(): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const name of readdirSync(DATA)) {
    if (name.endsWith(".nii.gz") || name.endsWith(".nii")) files.set(name, new Uint8Array(readFileSync(join(DATA, name))));
  }
  return files;
}

/** Collects warnings instead of printing them. */
export function collectWarnings(): { warnings: string[]; onWarning: (m: string) => void } {
  const warnings: string[] = [];
  return { warnings, onWarning: (m) => warnings.push(m) };
}

export interface NiftiSpec {
  shape: number[];
  datatype: number;
  values: number[];
  littleEndian?: boolean;
  sform?: number[][];
  qform?: { quatern: [number, number, number]; offset: [number, number, number]; pixdim: number[] };
  slope?: number;
  inter?: number;
}

/** Write a minimal NIfTI-1 file, for tests of the reader. */
export function makeNifti(spec: NiftiSpec): Uint8Array {
  const sizes: Record<number, number> = { 2: 1, 4: 2, 8: 4, 16: 4, 32: 8, 64: 8, 256: 1, 512: 2, 768: 4, 1792: 16 };
  const elem = sizes[spec.datatype];
  const n = spec.shape.reduce((a, b) => a * b, 1);
  const buf = new ArrayBuffer(352 + n * elem);
  const v = new DataView(buf);
  const le = spec.littleEndian ?? true;
  v.setInt32(0, 348, le);
  v.setInt16(40, spec.shape.length, le);
  spec.shape.forEach((d, i) => v.setInt16(42 + 2 * i, d, le));
  for (let i = spec.shape.length; i < 7; i++) v.setInt16(42 + 2 * i, 1, le);
  v.setInt16(70, spec.datatype, le);
  v.setInt16(72, elem * 8, le);
  const pixdim = spec.qform?.pixdim ?? [1, 1, 1, 1, 1, 1, 1, 1];
  pixdim.forEach((p, i) => v.setFloat32(76 + 4 * i, p, le));
  v.setFloat32(108, 352, le);
  v.setFloat32(112, spec.slope ?? 0, le);
  v.setFloat32(116, spec.inter ?? 0, le);
  if (spec.qform) {
    v.setInt16(252, 1, le);
    spec.qform.quatern.forEach((q, i) => v.setFloat32(256 + 4 * i, q, le));
    spec.qform.offset.forEach((q, i) => v.setFloat32(268 + 4 * i, q, le));
  }
  if (spec.sform) {
    v.setInt16(254, 2, le);
    spec.sform.forEach((row, r) => row.forEach((x, k) => v.setFloat32(280 + 16 * r + 4 * k, x, le)));
  }
  new Uint8Array(buf).set([0x6e, 0x2b, 0x31, 0], 344); // "n+1\0"

  const complex = spec.datatype === 32 || spec.datatype === 1792;
  const part = complex ? elem / 2 : elem;
  spec.values.forEach((x, i) => {
    const o = 352 + i * part;
    switch (spec.datatype) {
      case 2: v.setUint8(o, x); break;
      case 4: v.setInt16(o, x, le); break;
      case 8: v.setInt32(o, x, le); break;
      case 16: case 32: v.setFloat32(o, x, le); break;
      case 64: case 1792: v.setFloat64(o, x, le); break;
      case 256: v.setInt8(o, x); break;
      case 512: v.setUint16(o, x, le); break;
      case 768: v.setUint32(o, x, le); break;
    }
  });
  return new Uint8Array(buf);
}
