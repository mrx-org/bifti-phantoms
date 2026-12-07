// Saving: compared with what the Python writer saves (fixtures/reference_write.json), and
// round-tripped through the reader.

import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  isVolume,
  loadPhantom,
  loadPhantomFromZip,
  savePhantom,
  savePhantomToZip,
  type Phantom,
  type PropertyValue,
} from "../src/index.js";
import { dataFiles, readJson } from "./helpers.js";

interface SavedRef {
  json: string;
  constant_threshold: number | null;
  saved: Record<string, unknown>;
  niftis: Record<string, { header: string }>;
}
const reference = JSON.parse(readFileSync(new URL("./fixtures/reference_write.json", import.meta.url), "utf8")) as {
  saved: SavedRef[];
};
const files = dataFiles();
const quiet = { onWarning: () => {} };
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Deep equality with a relative tolerance for numbers (the resampling differs in the last bits). */
function expectClose(actual: unknown, expected: unknown, path = "$") {
  if (typeof expected === "number") {
    expect(typeof actual, path).toBe("number");
    expect(Math.abs((actual as number) - expected), path).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(expected)));
  } else if (Array.isArray(expected)) {
    expect(Array.isArray(actual) && actual.length, path).toBe(expected.length);
    expected.forEach((e, i) => expectClose((actual as unknown[])[i], e, `${path}[${i}]`));
  } else if (typeof expected === "object" && expected !== null) {
    expect(Object.keys(actual as object), path).toEqual(Object.keys(expected));
    for (const [k, e] of Object.entries(expected)) expectClose((actual as Record<string, unknown>)[k], e, `${path}.${k}`);
  } else {
    expect(actual, path).toEqual(expected);
  }
}

function expectSameValue(actual: PropertyValue, expected: PropertyValue, what: string) {
  if (!isVolume(expected)) {
    expect(actual, what).toBe(expected);
    return;
  }
  expect(isVolume(actual), what).toBe(true);
  if (!isVolume(actual)) return;
  expect(actual.shape, what).toEqual(expected.shape);
  expect(actual.affine, what).toEqual(expected.affine.map((row) => row.map(Math.fround)));
  expect(actual.data, what).toEqual(expected.data);
  expect(actual.imag, what).toEqual(expected.imag);
}

function expectSamePhantom(actual: Phantom, expected: Phantom) {
  const sorted = [...expected.tissues].sort((a, b) => (a.name < b.name ? -1 : 1));
  expect(actual.tissues.map((t) => t.name)).toEqual(sorted.map((t) => t.name));
  actual.tissues.forEach((t, i) => {
    const e = sorted[i];
    for (const key of ["density", "T1", "T2", "T2dash", "ADC", "dB0"] as const) expectSameValue(t[key], e[key], `${t.name}.${key}`);
    for (const key of ["B1tx", "B1rx"] as const) {
      expect(t[key].length).toBe(e[key].length);
      t[key].forEach((v, c) => expectSameValue(v, e[key][c], `${t.name}.${key}[${c}]`));
    }
  });
}

describe("savePhantom matches the Python writer", () => {
  it.each(reference.saved)("$json (constant threshold $constant_threshold)", async (ref) => {
    const phantom = await loadPhantom(readJson(ref.json), files, quiet);
    const saved = savePhantom(phantom, { jsonName: "out.json", constantThreshold: ref.constant_threshold ?? undefined });

    expect([...saved.keys()].sort()).toEqual([...Object.keys(ref.niftis), "out.json"].sort());
    expectClose(JSON.parse(decode(saved.get("out.json")!)), ref.saved);

    for (const [name, { header }] of Object.entries(ref.niftis)) {
      const ours = Buffer.from(gunzipSync(saved.get(name)!).subarray(0, 352));
      const theirs = Buffer.from(header, "hex");
      // Python always writes float64/complex128; maps that are float32 stay float32 here.
      const narrower: Record<number, number> = { 64: 16, 1792: 32 };
      const [ourType, theirType] = [ours.readInt16LE(70), theirs.readInt16LE(70)];
      expect([theirType, narrower[theirType]], name).toContain(ourType);
      ours.fill(0, 70, 74);
      theirs.fill(0, 70, 74);
      expect(ours.toString("hex"), name).toBe(theirs.toString("hex"));
    }

    // Loading the saved phantom gives back what was saved (resampled, func applied).
    const reloaded = await loadPhantom(decode(saved.get("out.json")!), saved, quiet);
    if (ref.constant_threshold === null) expectSamePhantom(reloaded, phantom);
    expect(reloaded.config.resliceTo).toBeUndefined();
  });
});

describe("savePhantom", () => {
  it("is deterministic and independent of the tissue order", async () => {
    const phantom = await loadPhantom(readJson("shapes.json"), files, quiet);
    const a = savePhantom(phantom);
    const b = savePhantom({ ...phantom, tissues: [...phantom.tissues].reverse() });
    expect([...a.keys()]).toEqual([...b.keys()]);
    for (const [name, bytes] of a) expect(Buffer.from(b.get(name)!).equals(Buffer.from(bytes)), name).toBe(true);
    expect([...a.keys()]).toContain("phantom_B1plus_1.nii.gz");
  });

  it("writes next to a JSON in a folder and keeps unknown fields", async () => {
    const config = JSON.parse(readJson("shapes.json"));
    config.note = "kept";
    config.tissues.disk.label = 3;
    const phantom = await loadPhantom(config, files, quiet);
    const saved = savePhantom(phantom, { jsonName: "out/p.v2.json" });
    expect([...saved.keys()].every((k) => k.startsWith("out/p.v2_") || k === "out/p.v2.json")).toBe(true);
    const json = JSON.parse(decode(saved.get("out/p.v2.json")!));
    expect(json.note).toBe("kept");
    expect(json.tissues.disk.label).toBe(3);
    expect(json.tissues.disk.density).toBe("p.v2_density.nii.gz[1]"); // sorted: background, disk, ring
  });

  it("round-trips through a zip", async () => {
    const phantom = await loadPhantom(readJson("subj42-3T.json"), files, quiet);
    const zip = savePhantomToZip(phantom);
    expect(Buffer.from(savePhantomToZip(phantom)).equals(Buffer.from(zip))).toBe(true);
    expectSamePhantom(await loadPhantomFromZip(zip, quiet), phantom);
  });

  it("collapses (nearly) constant maps but never density", async () => {
    const phantom = await loadPhantom(readJson("shapes.json"), files, quiet);
    const disk = phantom.tissues[0];
    const constant = { ...disk.density, data: new Float32Array(disk.density.data.length).fill(0.5) };
    disk.T2 = constant;
    disk.density = constant;
    const exact = JSON.parse(decode(savePhantom(phantom, { constantThreshold: 0 }).get("phantom.json")!));
    expect(exact.tissues.disk.T2).toBe(0.5);
    expect(exact.tissues.disk.density).toMatch(/density/);
    const off = JSON.parse(decode(savePhantom(phantom).get("phantom.json")!));
    expect(off.tissues.disk.T2).toMatch(/T2/);
  });

  it("rejects tissues on different grids in one file", async () => {
    const phantom = await loadPhantom(readJson("shapes.json"), files, quiet);
    phantom.tissues[1].density = { ...phantom.tissues[1].density, affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] };
    expect(() => savePhantom(phantom)).toThrow(/different grids/);
  });
});
