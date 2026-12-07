import { readFileSync } from "node:fs";
import { gunzipSync as zlibGunzip } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  crc32,
  gzip,
  niftiHeader,
  niftiVolume,
  parseNifti,
  stackType,
  writeNifti,
  writeNiftiStack,
  type Affine,
  type NiftiWriteType,
  type Shape3,
} from "../src/index.js";

interface HeaderRef {
  shape: Shape3;
  volumes: number;
  affine: Affine;
  dtype: string;
  hex: string;
}
const reference = JSON.parse(readFileSync(new URL("./fixtures/reference_write.json", import.meta.url), "utf8")) as {
  nifti_headers: HeaderRef[];
};
const DTYPES: Record<string, NiftiWriteType> = { "<f4": "float32", "<f8": "float64", "<c8": "complex64", "<c16": "complex128" };
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

const affine: Affine = [[2, 0, 0, -10], [0, 3, 0, 5], [0, 0, 4, 1]];
const shape: Shape3 = [2, 3, 2];

describe("niftiHeader", () => {
  it.each(reference.nifti_headers)("matches the Python writer byte for byte ($dtype, $shape)", (ref) => {
    expect(hex(niftiHeader(ref.shape, ref.volumes, ref.affine, DTYPES[ref.dtype]))).toBe(ref.hex);
  });
});

describe("writeNiftiStack", () => {
  const a = Float64Array.from({ length: 12 }, (_, i) => i / 3);
  const b = Float64Array.from({ length: 12 }, (_, i) => -i);

  it("round-trips through the reader, sharing identical volumes", () => {
    const { bytes, slots } = writeNiftiStack([{ data: a }, { data: b }, { data: a.slice() }], shape, affine);
    expect(slots).toEqual([0, 1, 0]);
    const nifti = parseNifti(bytes);
    expect(nifti.shape).toEqual([2, 3, 2, 2]);
    expect(nifti.datatype).toBe(64);
    expect(nifti.affine).toEqual(affine);
    expect([...niftiVolume(nifti, 0).data]).toEqual([...a]);
    expect([...niftiVolume(nifti, 1).data]).toEqual([...b]);
  });

  it("is deterministic and readable by zlib", () => {
    const first = writeNiftiStack([{ data: a }], shape, affine).bytes;
    expect(hex(writeNiftiStack([{ data: a }], shape, affine).bytes)).toBe(hex(first));
    // gzip header: no mtime, no file name, OS unknown
    expect([...first.subarray(0, 10)]).toEqual([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
    const raw = writeNiftiStack([{ data: a }], shape, affine, { gzip: false }).bytes;
    expect(hex(zlibGunzip(first))).toBe(hex(raw));
    expect(raw.length).toBe(352 + 12 * 8);
  });

  it("keeps the element type, promoting mixed stacks", () => {
    const f32 = { data: Float32Array.from(a) };
    const c64 = { data: Float32Array.from(a), imag: Float32Array.from(b) };
    expect(stackType([f32])).toBe("float32");
    expect(stackType([f32, { data: a }])).toBe("float64");
    expect(stackType([c64])).toBe("complex64");
    expect(stackType([c64, f32])).toBe("complex128");

    const nifti = parseNifti(writeNiftiStack([c64, f32], shape, affine).bytes);
    expect(nifti.datatype).toBe(1792);
    const complex = niftiVolume(nifti, 0);
    expect([...complex.imag!]).toEqual([...Float32Array.from(b)]);
    expect([...niftiVolume(nifti, 1).imag!]).toEqual(new Array(12).fill(0));
  });

  it("writes a single volume and rejects a wrong voxel count", () => {
    const nifti = parseNifti(writeNifti({ shape, affine, data: Float32Array.from(a) }));
    expect(nifti.shape).toEqual([2, 3, 2, 1]);
    expect(nifti.datatype).toBe(16);
    expect(() => writeNiftiStack([{ data: new Float64Array(5) }], shape, affine)).toThrow(/12/);
    expect(() => writeNiftiStack([], shape, affine)).toThrow();
  });
});

describe("gzip", () => {
  it("is plain gzip with a correct CRC", () => {
    const data = new TextEncoder().encode("bifti ".repeat(100));
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(hex(zlibGunzip(gzip(data)))).toBe(hex(data));
  });
});
