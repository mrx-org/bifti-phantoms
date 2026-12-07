import { gzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { niftiVolume, parseNifti } from "../src/index.js";
import { dataFiles, makeNifti } from "./helpers.js";

const sform = [
  [2, 0, 0, -10],
  [0, 3, 0, 5],
  [0, 0, 4, 1],
];

describe("parseNifti", () => {
  it("reads the example files (gzip detected by content)", () => {
    const nifti = parseNifti(dataFiles().get("shapes_density.nii.gz")!);
    expect(nifti.shape).toEqual([40, 32, 4, 3]);
    expect(nifti.affineSource).toBe("sform");
    expect(nifti.affine).toEqual([[3, 0, 0, -60], [0, 3, 0, -48], [0, 0, 5, -10]]);
    const v = niftiVolume(nifti, 2);
    expect(v.data).toBeInstanceOf(Float32Array);
    expect(v.data.length).toBe(40 * 32 * 4);
  });

  it.each([true, false])("reads float32 in either byte order (little endian: %s)", (littleEndian) => {
    const values = Array.from({ length: 2 * 3 * 1 * 2 }, (_, i) => i + 0.25);
    const bytes = makeNifti({ shape: [2, 3, 1, 2], datatype: 16, values, littleEndian, sform });
    for (const input of [bytes, gzipSync(bytes), bytes.buffer as ArrayBuffer]) {
      const nifti = parseNifti(input);
      expect(nifti.littleEndian).toBe(littleEndian);
      expect(nifti.affine).toEqual(sform);
      expect([...niftiVolume(nifti, 1).data]).toEqual(values.slice(6));
    }
  });

  it("applies scl_slope / scl_inter and widens the data", () => {
    const bytes = makeNifti({ shape: [3, 1, 1], datatype: 4, values: [-2, 0, 7], slope: 0.5, inter: 1, sform });
    const v = niftiVolume(parseNifti(bytes), 0);
    expect(v.data).toBeInstanceOf(Float64Array);
    expect([...v.data]).toEqual([0, 1, 4.5]);
  });

  it.each([
    [2, [0, 255], Float32Array],
    [256, [-128, 127], Float32Array],
    [512, [0, 65535], Float32Array],
    [8, [-(2 ** 31), 2 ** 31 - 1], Float64Array],
    [768, [0, 2 ** 32 - 1], Float64Array],
    [64, [Math.PI, -1e300], Float64Array],
  ])("reads datatype %i", (datatype, values, type) => {
    const v = niftiVolume(parseNifti(makeNifti({ shape: [2, 1, 1], datatype, values, sform })), 0);
    expect(v.data).toBeInstanceOf(type);
    expect([...v.data]).toEqual(values);
  });

  it("reads complex128", () => {
    const v = niftiVolume(parseNifti(makeNifti({ shape: [2, 1, 1], datatype: 1792, values: [1, -2, 3, 4], sform })), 0);
    expect([...v.data]).toEqual([1, 3]);
    expect([...v.imag!]).toEqual([-2, 4]);
  });

  it("falls back to the qform, then to the voxel sizes", () => {
    // 180 degrees about z: quaternion (b, c, d) = (0, 0, 1).
    const q = makeNifti({
      shape: [1, 1, 1],
      datatype: 16,
      values: [1],
      qform: { quatern: [0, 0, 1], offset: [1, 2, 3], pixdim: [1, 2, 3, 4, 1, 1, 1, 1] },
    });
    const nq = parseNifti(q);
    expect(nq.affineSource).toBe("qform");
    expect(nq.affine.flat().map((x) => x + 0)).toEqual([-2, 0, 0, 1, 0, -3, 0, 2, 0, 0, 4, 3]);

    const p = parseNifti(makeNifti({ shape: [1, 1, 1], datatype: 16, values: [1] }));
    expect(p.affineSource).toBe("pixdim");
    expect(p.affine).toEqual([[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]);
  });

  it("treats a 3-D file as one volume", () => {
    const nifti = parseNifti(makeNifti({ shape: [2, 2, 1], datatype: 16, values: [1, 2, 3, 4], sform }));
    expect(nifti.shape).toEqual([2, 2, 1, 1]);
    expect(() => niftiVolume(nifti, 1)).toThrow(/out of range/);
  });

  it("rejects what it cannot read", () => {
    expect(() => parseNifti(new Uint8Array(10))).toThrow(/too short/);
    expect(() => parseNifti(new Uint8Array(400))).toThrow(/not a NIfTI-1/);
    const v2 = new Uint8Array(600);
    new DataView(v2.buffer).setInt32(0, 540, true);
    expect(() => parseNifti(v2)).toThrow(/NIfTI-2/);
    expect(() => parseNifti(makeNifti({ shape: [1, 1, 1, 1, 2], datatype: 16, values: [1, 2], sform }))).toThrow(/dimensions/);
    const truncated = makeNifti({ shape: [4, 4, 4], datatype: 16, values: [], sform }).slice(0, 360);
    expect(() => parseNifti(truncated)).toThrow(/truncated/);
    const rgb = makeNifti({ shape: [1, 1, 1], datatype: 16, values: [0], sform });
    new DataView(rgb.buffer).setInt16(70, 128, true);
    expect(() => parseNifti(rgb)).toThrow(/datatype 128/);
  });
});
