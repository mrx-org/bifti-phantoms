import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defaultCacheDir, fileCache, loadPhantomFile, savePhantomToDir } from "../src/node.js";
import { DATA } from "./helpers.js";

const quiet = { onWarning: () => {} };
const tmp = mkdtempSync(join(tmpdir(), "bifti-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("@mrx-org/bifti/node", () => {
  it("loads a phantom from its path and saves it into a folder", async () => {
    const phantom = await loadPhantomFile(join(DATA, "shapes_resliced.json"), quiet);
    const out = join(tmp, "saved");
    const json = await savePhantomToDir(out, phantom, { jsonName: "p.json" });
    expect(json).toBe(join(out, "p.json"));
    expect(readdirSync(out)).toContain("p_density.nii.gz");
    const again = await loadPhantomFile(json, quiet);
    expect(again.tissues.map((t) => t.name)).toEqual(["background", "disk", "ring"]);
    expect(again.grid).toEqual({ shape: phantom.grid.shape, affine: phantom.grid.affine.map((r) => r.map(Math.fround)) });
  });

  it("resolves absolute NIfTI paths as they are", async () => {
    // Every reference ("shapes_*.nii.gz[i]") made absolute, the JSON written elsewhere.
    const text = readFileSync(join(DATA, "shapes.json"), "utf8");
    const path = join(tmp, "absolute.json");
    writeFileSync(path, text.replaceAll('"shapes_', JSON.stringify(join(DATA, "shapes_")).slice(0, -1)));
    const phantom = await loadPhantomFile(path, quiet);
    expect(phantom.tissues).toHaveLength(3);
  });

  it("caches registry downloads in a folder", async () => {
    const cache = fileCache(join(tmp, "cache"));
    expect(await cache.get("c-10.1_zenodo.1/a.json")).toBeUndefined();
    await cache.set("c-10.1_zenodo.1/a.json", new Uint8Array([1, 2, 3]));
    expect([...((await cache.get("c-10.1_zenodo.1/a.json")) as Uint8Array)]).toEqual([1, 2, 3]);
    expect(readdirSync(join(tmp, "cache", "c-10.1_zenodo.1"))).toEqual(["a.json"]);
    expect(defaultCacheDir()).toMatch(/bifti$/);
  });

  it("writes the same cache file from concurrent calls without mixing them", async () => {
    // Many writers of one key at once (same process, same millisecond): each must use a
    // temporary file of its own, so every rename succeeds and the result is one whole copy.
    const cache = fileCache(join(tmp, "race"));
    const key = "c-10.1_zenodo.1/big.bin";
    const bytes = new Uint8Array(1 << 20);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    await Promise.all(Array.from({ length: 16 }, () => cache.set(key, bytes)));
    expect(Buffer.compare(Buffer.from((await cache.get(key)) as Uint8Array), Buffer.from(bytes))).toBe(0);
    expect(readdirSync(join(tmp, "race", "c-10.1_zenodo.1"))).toEqual(["big.bin"]);
  });
});
