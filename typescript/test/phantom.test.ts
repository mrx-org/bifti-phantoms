import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  isVolume,
  loadPhantom,
  loadPhantomFromZip,
  parseNiftiRef,
  parsePhantom,
  PATIENT_POSITIONS,
  patientToScanner,
  placedAffine,
  referencedFiles,
  scannerAffine,
  stringifyPhantom,
  toPhantomJson,
  toScannerAffine,
  transferables,
  voxelToWorld,
  type Affine,
  type Volume,
} from "../src/index.js";
import { collectWarnings, dataFiles, makeNifti, readJson } from "./helpers.js";

const files = dataFiles();
const quiet = { onWarning: () => {} };
const minimal = {
  $schema: "https://example.org/x/bifti-phantom-v1.schema.json",
  units: JSON.parse(readJson("shapes.json")).units,
  system: { gyro: 42.5764, B0: 3 },
  tissues: { a: { density: "shapes_density.nii.gz[0]" } },
};

describe("parsePhantom", () => {
  it("parses the example and fills in defaults", () => {
    const config = parsePhantom(readJson("shapes.json"), quiet);
    expect(Object.keys(config.tissues)).toEqual(["disk", "ring", "background"]);
    expect(config.patient).toEqual({ position: "HFS" });
    expect(config.system).toEqual({ gyro: 42.5764, B0: 3 });
    const bg = config.tissues.background;
    expect(bg.density).toEqual({ file: "shapes_density.nii.gz", index: 2 });
    expect([bg.T1, bg.T2, bg.T2dash, bg.ADC, bg.dB0]).toEqual([4, 2, Infinity, 0, 0]);
    expect([bg.B1tx, bg.B1rx]).toEqual([[1], [1]]);
    expect(config.tissues.ring.dB0).toEqual({ file: { file: "shapes_dB0.nii.gz", index: 0 }, func: "x * 0.5 + 10" });
    expect(referencedFiles(config)).toEqual(["shapes_density.nii.gz", "shapes_dB0.nii.gz", "shapes_B1.nii.gz"]);
  });

  it("accepts the older nifti-phantom-v1 schema", () => {
    expect(parsePhantom(readJson("subj42-3T.json"), quiet).resliceTo?.resolution).toEqual([100, 100, 1]);
  });

  it("rejects other schemas, units and positions", () => {
    expect(() => parsePhantom({ ...minimal, $schema: "bifti-phantom-v2" })).toThrow(/\$schema/);
    expect(() => parsePhantom({ ...minimal, units: { ...minimal.units, T1: "ms" } })).toThrow(/units/);
    expect(() => parsePhantom({ ...minimal, patient: { position: "LFS" } })).toThrow(/patient position/);
    expect(() => parsePhantom({ ...minimal, tissues: {} })).toThrow(/at least one tissue/);
    expect(() => parsePhantom({ ...minimal, tissues: { a: { density: 1 } } })).toThrow(/density/);
    expect(() => parsePhantom({ ...minimal, tissues: { a: { density: "a.nii" } } })).toThrow(/<index>/);
    expect(() => parsePhantom({ ...minimal, tissues: { a: { density: "a.nii[0]", "B1+": "b.nii[0]" } } })).toThrow(/array/);
    expect(() => parsePhantom({ ...minimal, reslice_to: { affine: [[1, 0, 0, 0]], resolution: [1, 1, 1] } })).toThrow(/affine/);
    expect(() =>
      parsePhantom({ ...minimal, reslice_to: { affine: placedAffine({ affine: eye(), resolution: [1, 1, 1] }), resolution: [1, 1, 1], move_to: "middle" } }),
    ).toThrow(/move_to/);
  });

  it("warns about unknown fields at every level and ignores them", () => {
    const { warnings, onWarning } = collectWarnings();
    parsePhantom(
      {
        ...minimal,
        extra: 1,
        system: { ...minimal.system, typo: 1 },
        patient: { position: "FFS", x: 1 },
        reslice_to: { affine: eye(), resolution: [1, 1, 1], y: 1 },
        tissues: { a: { density: "d.nii[0]", T3: 1, dB0: { file: "f.nii[0]", func: "x", z: 1 } } },
      },
      { onWarning },
    );
    expect(warnings).toHaveLength(6);
    for (const key of ["extra", "typo", "x", "y", "T3", "z"]) {
      expect(warnings.some((w) => w.includes(`"${key}"`))).toBe(true);
    }
  });

  it("writes the JSON back: defaults left out, unknown phantom and tissue fields kept", () => {
    for (const name of ["shapes.json", "shapes_resliced.json", "shapes_downsampled.json", "subj42-3T.json"]) {
      const config = parsePhantom(readJson(name), quiet);
      const text = stringifyPhantom(config);
      expect(text.endsWith("}\n")).toBe(true);
      expect(parsePhantom(text, quiet)).toEqual(config);
    }
    const config = parsePhantom(
      {
        ...minimal,
        extra: { nested: [1, 2] },
        reslice_to: { affine: eye(), resolution: [2, 3, 4], move_to: "center" },
        tissues: { a: { density: "d.nii[0]", T1: 1, T2: Infinity, ADC: 0, "B1+": [1], "B1-": [1, "b.nii[2]"], note: "x" } },
      },
      quiet,
    );
    expect(config.unknown).toEqual({ extra: { nested: [1, 2] } });
    expect(toPhantomJson(config)).toEqual({
      ...minimal,
      reslice_to: { affine: eye(), resolution: [2, 3, 4], move_to: "center" },
      tissues: { a: { density: "d.nii[0]", T1: 1, "B1-": [1, "b.nii[2]"], note: "x" } },
      extra: { nested: [1, 2] },
    });
    config.tissues.a.dB0 = Infinity;
    expect(() => toPhantomJson(config)).toThrow(/dB0 is Infinity/);
  });

  it("parses references", () => {
    expect(parseNiftiRef("dir/a[b].nii.gz[12]")).toEqual({ file: "dir/a[b].nii.gz", index: 12 });
    expect(() => parseNiftiRef("a.nii[-1]")).toThrow();
  });
});

describe("loadPhantom", () => {
  it("loads the native example: maps, numbers and the func", async () => {
    const phantom = await loadPhantom(readJson("shapes.json"), files, quiet);
    expect(phantom.tissues.map((t) => t.name)).toEqual(["disk", "ring", "background"]);
    expect(phantom.grid.shape).toEqual([40, 32, 4]);
    expect(phantom.grid.affine).toEqual([
      [3, 0, 0, -60],
      [0, 3, 0, -48],
      [0, 0, 5, -10],
    ]);

    const [disk, ring, background] = phantom.tissues;
    expect(disk.T1).toBe(1);
    expect(background.T2dash).toBe(Infinity);
    expect(disk.B1tx).toHaveLength(2);
    expect(disk.B1rx).toEqual([1]);
    expect(isVolume(disk.dB0)).toBe(true);

    // Voxel order is x fastest: check against the generator's formula (generate.py).
    const dB0 = disk.dB0 as Volume;
    const [nx, ny, nz] = dB0.shape;
    for (const [x, y, z] of [[0, 0, 0], [39, 5, 2], [7, 31, 3], [20, 16, 1]]) {
      const u = (x - (nx - 1) / 2) / (nx / 2);
      const v = (y - (ny - 1) / 2) / (ny / 2);
      const w = (z - (nz - 1) / 2) / (nz / 2);
      expect(dB0.data[x + nx * (y + ny * z)]).toBeCloseTo(40 * u - 25 * v ** 2 + 15 * u * v + 5 * w, 4);
    }

    // The ring's dB0 is the same map through "x * 0.5 + 10".
    const ringDB0 = ring.dB0 as Volume;
    for (let i = 0; i < dB0.data.length; i += 97) expect(ringDB0.data[i]).toBeCloseTo(dB0.data[i] * 0.5 + 10, 5);

    expect(disk.density.data.length).toBe(40 * 32 * 4);
  });

  it("puts every map on the reslice_to grid and reports the grid", async () => {
    const { warnings, onWarning } = collectWarnings();
    const phantom = await loadPhantom(readJson("subj42-3T.json"), files, { onWarning });
    expect(warnings).toEqual([]);
    expect(phantom.grid).toEqual({ shape: [100, 100, 1], affine: [[2.2, 0, 0, -110], [0, 2.2, 0, -110], [0, 0, 8, 0]] });
    const gm = phantom.tissues.find((t) => t.name === "gm")!;
    expect(gm.B1tx).toHaveLength(8);
    for (const v of [gm.density, gm.dB0, ...gm.B1tx] as Volume[]) expect(v.shape).toEqual([100, 100, 1]);
    expect(phantom.patientPosition).toBe("FFS");
  });

  it("accepts a function as file source and reports missing files", async () => {
    const requested: string[] = [];
    const phantom = await loadPhantom(
      readJson("shapes.json"),
      async (path) => {
        requested.push(path);
        return files.get(path)!;
      },
      quiet,
    );
    expect(phantom.tissues).toHaveLength(3);
    // Each file is read once.
    expect(requested.sort()).toEqual(["shapes_B1.nii.gz", "shapes_dB0.nii.gz", "shapes_density.nii.gz"]);
    await expect(loadPhantom(readJson("shapes.json"), new Map(), quiet)).rejects.toThrow(/not provided/);
    await expect(
      loadPhantom({ ...minimal, tissues: { a: { density: "shapes_density.nii.gz[3]" } } }, files, quiet),
    ).rejects.toThrow(/out of range/);
  });

  it("rejects complex data outside B1", async () => {
    const config = JSON.parse(readJson("shapes.json"));
    const complex = makeComplexNifti();
    config.tissues.disk.T1 = "c.nii[0]";
    await expect(loadPhantom(config, new Map([...files, ["c.nii", complex]]), quiet)).rejects.toThrow(/real-valued/);
    config.tissues.disk.T1 = 1;
    config.tissues.disk["B1+"] = ["c.nii[0]"];
    const phantom = await loadPhantom(config, new Map([...files, ["c.nii", complex]]), quiet);
    const b1 = phantom.tissues[0].B1tx[0] as Volume;
    expect(b1.imag).toBeInstanceOf(Float32Array);
    expect(b1.imag![1]).toBe(0.5);
  });

  it("warns when a NIfTI has no sform", async () => {
    const noSform = makeNifti({
      shape: [2, 2, 1, 1],
      datatype: 16,
      values: [1, 1, 1, 1],
      qform: { quatern: [0, 0, 0], offset: [0, 0, 0], pixdim: [1, 2, 2, 2, 1, 1, 1, 1] },
    });
    const { warnings, onWarning } = collectWarnings();
    const phantom = await loadPhantom(
      { ...minimal, tissues: { a: { density: "q.nii[0]", T1: "q.nii[0]" } } },
      new Map([["q.nii", noSform]]),
      { onWarning },
    );
    expect(phantom.grid.affine).toEqual([[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0]]);
    expect(warnings).toEqual([expect.stringMatching(/q\.nii has no sform .* qform/)]);
  });

  it("can be structured-cloned and transferred (Web Worker)", async () => {
    const phantom = await loadPhantom(readJson("shapes.json"), files, quiet);
    const clone = structuredClone(phantom);
    expect((clone.tissues[0].dB0 as Volume).data).toEqual((phantom.tissues[0].dB0 as Volume).data);
    const buffers = transferables(phantom);
    expect(buffers.length).toBeGreaterThan(0);
    expect(new Set(buffers).size).toBe(buffers.length);
    const moved = structuredClone(phantom, { transfer: buffers });
    expect(moved.tissues[0].density.data.length).toBe(40 * 32 * 4);
    expect(phantom.tissues[0].density.data.length).toBe(0); // detached
  });
});

describe("loadPhantomFromZip", () => {
  const zipOf = (entries: Record<string, Uint8Array>) => zipSync(entries);
  const enc = (s: string) => new TextEncoder().encode(s);

  it("loads a flat zip, as the registry browser downloads it", async () => {
    const zip = zipOf({
      "shapes.json": enc(readJson("shapes.json")),
      ...Object.fromEntries([...files].filter(([n]) => n.startsWith("shapes"))),
    });
    const phantom = await loadPhantomFromZip(zip.buffer as ArrayBuffer, quiet);
    expect(phantom.tissues).toHaveLength(3);
    expect(phantom.patientPosition).toBe("HFS");
  });

  it("resolves references relative to the JSON inside the zip and needs jsonName for several", async () => {
    const shared = Object.fromEntries([...files].filter(([n]) => n.startsWith("shapes")).map(([n, b]) => [`p/data/${n}`, b]));
    const config = JSON.parse(readJson("shapes.json"));
    for (const t of Object.values(config.tissues) as Record<string, unknown>[]) t.density = `data/${t.density}`;
    config.tissues.disk.dB0 = "./data/shapes_dB0.nii.gz[0]";
    config.tissues.disk["B1+"] = ["data/shapes_B1.nii.gz[0]"];
    config.tissues.ring.dB0 = { file: "data/../data/shapes_dB0.nii.gz[0]", func: "x" };
    const zip = zipOf({ "p/a.json": enc(JSON.stringify(config)), "p/b.json": enc("{}"), ...shared });
    await expect(loadPhantomFromZip(zip, quiet)).rejects.toThrow(/several JSON/);
    const phantom = await loadPhantomFromZip(zip, { ...quiet, jsonName: "p/a.json" });
    expect(phantom.tissues[1].dB0).toMatchObject({ shape: [40, 32, 4] });
  });
});

describe("patient position", () => {
  it("defines proper rotations, FFS the identity, HFS diag(-1, 1, -1)", () => {
    for (const m of Object.values(PATIENT_POSITIONS)) {
      const det =
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
        m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
        m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
      expect(det).toBe(1);
    }
    expect(patientToScanner()).toEqual(eye3());
    expect(patientToScanner("HFS")).toEqual([[-1, 0, 0], [0, 1, 0], [0, 0, -1]]);
    expect(() => patientToScanner("XYZ")).toThrow();
    // Head first: superior points into the bore (-Z); feet first: +Z.
    for (const [code, m] of Object.entries(PATIENT_POSITIONS)) expect(m[2][2]).toBe(code.startsWith("HF") ? -1 : 1);
  });

  it("composes affines with the position", async () => {
    const phantom = await loadPhantom(readJson("shapes.json"), files, quiet);
    expect(phantom.scannerMatrix).toEqual(PATIENT_POSITIONS.HFS);
    const a = scannerAffine(phantom, phantom.tissues[0].density);
    expect(a).toEqual([
      [-3, 0, 0, 60],
      [0, 3, 0, -48],
      [0, 0, -5, 10],
    ]);
    const affine: Affine = [[0, 1, 0, 2], [1, 0, 0, 3], [0, 0, 1, 4]];
    expect(toScannerAffine(affine, "FFDR")).toEqual([[1, 0, 0, 3], [0, -1, 0, -2], [0, 0, 1, 4]]);
  });
});

describe("placedAffine (move_to)", () => {
  const sampled: Affine = [[3, 0, 0, -50], [0, 2, 0, 7], [0, 0, 5, 12]];
  it("keeps the grid without move_to", () => {
    expect(placedAffine({ affine: sampled, resolution: [4, 5, 1] })).toEqual(sampled);
  });
  it.each([4, 5])("center puts voxel n//2 at the origin (n = %i)", (n) => {
    const placed = placedAffine({ affine: sampled, resolution: [n, n, 1], moveTo: "center" });
    const half = Math.floor(n / 2);
    expect(voxelToWorld(placed, [half, half, 0])).toEqual([0, 0, 0]);
    expect(voxelToWorld(placed, [0, 0, 0])[0]).toBe(-3 * half);
  });
  it("uses an explicit affine as given and warns about stretching", () => {
    const target: Affine = [[1, 0, 0, 0], [0, 2, 0, 0], [0, 0, 5, 0]];
    const { warnings, onWarning } = collectWarnings();
    const config = parsePhantom({ ...minimal, reslice_to: { affine: sampled, resolution: [4, 5, 1], move_to: target } }, { onWarning });
    expect(placedAffine(config.resliceTo!)).toEqual(target);
    expect(warnings.some((w) => w.includes("stretched"))).toBe(true);
  });
});

describe("oblique reslice_to", () => {
  it("warns that the quadrature is approximate", async () => {
    const c = 0.8;
    const s = 0.6;
    const config = JSON.parse(readJson("shapes.json"));
    config.reslice_to = { affine: [[30 * c, -30 * s, 0, -30], [30 * s, 30 * c, 0, -30], [0, 0, 5, -10]], resolution: [3, 3, 4] };
    const capped = collectWarnings();
    await loadPhantom(config, files, { onWarning: capped.onWarning });
    expect(capped.warnings.length).toBeGreaterThan(0);
    expect(capped.warnings.every((w) => w.includes("under-sampled") && w.includes("8x8x1"))).toBe(true);
    const full = collectWarnings();
    await loadPhantom(config, files, { onWarning: full.onWarning, maxSubsteps: 10 });
    expect(full.warnings.every((w) => !w.includes("under-sampled") && w.includes("10x10x1"))).toBe(true);
  });
});

function eye(): Affine {
  return [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]];
}
function eye3() {
  return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
}

/** A complex64 NIfTI on the shapes grid: value i + 0.5i at voxel i. */
function makeComplexNifti(): Uint8Array {
  const [nx, ny, nz] = [40, 32, 4];
  const n = nx * ny * nz;
  const buf = new ArrayBuffer(352 + n * 8);
  const v = new DataView(buf);
  v.setInt32(0, 348, true);
  [4, nx, ny, nz, 1, 1, 1, 1].forEach((d, i) => v.setInt16(40 + 2 * i, d, true));
  v.setInt16(70, 32, true);
  v.setInt16(72, 64, true);
  v.setFloat32(108, 352, true);
  v.setInt16(254, 2, true);
  [[3, 0, 0, -60], [0, 3, 0, -48], [0, 0, 5, -10]].forEach((row, r) => row.forEach((x, k) => v.setFloat32(280 + 16 * r + 4 * k, x, true)));
  new Uint8Array(buf).set([0x6e, 0x2b, 0x31, 0], 344);
  for (let i = 0; i < n; i++) {
    v.setFloat32(352 + 8 * i, i, true);
    v.setFloat32(356 + 8 * i, 0.5, true);
  }
  return new Uint8Array(buf);
}
