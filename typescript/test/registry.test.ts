// Catalog and registry access against a fake `fetch` (no network in the tests): the repo's
// own registry.json / catalog.json, and a Zenodo record served from the example data.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CATALOG_URL,
  downloadRegistryPhantom,
  extractFromTar,
  flattenPhantoms,
  loadCatalog,
  loadRegistry,
  loadRegistryPhantom,
  REGISTRY_URL,
  zenodoFileUrl,
  zenodoRecordId,
  type Registry,
  type RegistryCache,
} from "../src/index.js";
import { dataFiles, readJson } from "./helpers.js";

const repoFile = (name: string) => readFileSync(new URL(`../../${name}`, import.meta.url));
const enc = (s: string) => new TextEncoder().encode(s);

/** A fake `fetch` serving `routes` (URL -> bytes) and recording every request. */
function fakeFetch(routes: Map<string, Uint8Array>) {
  const requests: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    const body = routes.get(url);
    return body ? new Response(new Uint8Array(body)) : new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

/** A minimal ustar archive; a name over 100 bytes gets a pax header. */
function tar(entries: Record<string, Uint8Array>): Uint8Array {
  const blocks: Uint8Array[] = [];
  const header = (name: string, size: number, type: string) => {
    const h = new Uint8Array(512);
    h.set(enc(name.slice(0, 100)), 0);
    h.set(enc(size.toString(8).padStart(11, "0")), 124);
    h[156] = type.charCodeAt(0);
    h.set(enc("ustar\u000000"), 257);
    return h;
  };
  const push = (name: string, body: Uint8Array, type: string) => {
    blocks.push(header(name, body.length, type), body, new Uint8Array((512 - (body.length % 512)) % 512));
  };
  for (const [name, body] of Object.entries(entries)) {
    if (name.length > 100) {
      const record = ` path=${name}\n`;
      push("PaxHeader", enc(`${record.length + String(record.length + 2).length}${record}`), "x");
    }
    push(name, body, "0");
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((a, b) => a + b.length, 0));
  let o = 0;
  for (const b of blocks) {
    out.set(b, o);
    o += b.length;
  }
  return out;
}

const registry: Registry = {
  "test-shapes-1": {
    description: "Shapes",
    authors: [{ name: "Doe, Jane" }],
    license: "CC0-1.0",
    doi: "10.5281/zenodo.123",
    phantoms: ["shapes.json", { group: "resliced", phantoms: ["shapes_resliced.json"] }],
  },
  "test-subj-1": {
    description: "Subject",
    authors: [{ name: "Doe, Jane" }],
    license: "CC0-1.0",
    doi: "10.5281/zenodo.456",
    phantoms: ["subj42-3T.json"],
  },
};

/** Record 123 has its JSONs in configs.tar, record 456 as plain files. */
function zenodo() {
  const routes = new Map<string, Uint8Array>();
  for (const [name, bytes] of dataFiles()) {
    routes.set(zenodoFileUrl("123", name), bytes);
    routes.set(zenodoFileUrl("456", name), bytes);
  }
  routes.set(
    zenodoFileUrl("123", "configs.tar"),
    tar({ "shapes.json": enc(readJson("shapes.json")), "shapes_resliced.json": enc(readJson("shapes_resliced.json")) }),
  );
  routes.set(zenodoFileUrl("456", "subj42-3T.json"), enc(readJson("subj42-3T.json")));
  return routes;
}

describe("catalog and registry", () => {
  it("loads the repo's catalog.json and registry.json, every catalog entry resolving", async () => {
    const { fetch } = fakeFetch(new Map([[CATALOG_URL, repoFile("catalog.json")], [REGISTRY_URL, repoFile("registry.json")]]));
    const catalog = await loadCatalog({ fetch });
    const reg = await loadRegistry({ fetch });
    expect(Object.keys(catalog).length).toBeGreaterThan(0);
    for (const collection of Object.values(catalog)) {
      expect(reg[collection]).toBeDefined();
      expect(flattenPhantoms(reg[collection].phantoms).length).toBeGreaterThan(0);
      expect(zenodoRecordId(reg[collection].doi)).toMatch(/^\d+$/);
    }
  });

  it("flattens nested groups depth-first", () => {
    expect(flattenPhantoms(["a", { group: "g", phantoms: ["b", { group: "h", phantoms: ["c"] }] }, "d"])).toEqual(["a", "b", "c", "d"]);
    expect(() => zenodoRecordId("10.1000/xyz")).toThrow(/Zenodo/);
  });
});

describe("downloadRegistryPhantom", () => {
  it("takes the JSON from configs.tar first, then the NIfTIs", async () => {
    const { fetch, requests } = fakeFetch(zenodo());
    const { json, files } = await downloadRegistryPhantom("test-shapes-1", "shapes_resliced.json", { fetch, registry });
    expect(json).toBe(readJson("shapes_resliced.json"));
    expect([...files.keys()].sort()).toEqual(["shapes_B1.nii.gz", "shapes_dB0.nii.gz", "shapes_density.nii.gz"]);
    expect(requests[0]).toBe(zenodoFileUrl("123", "configs.tar"));
    expect(requests).not.toContain(zenodoFileUrl("123", "shapes_resliced.json"));
  });

  it("falls back to the file itself and loads the phantom", async () => {
    const { fetch, requests } = fakeFetch(zenodo());
    const phantom = await loadRegistryPhantom("test-subj-1", "subj42-3T.json", { fetch, registry, onWarning: () => {} });
    expect(phantom.grid.shape).toEqual([100, 100, 1]);
    expect(requests.slice(0, 2)).toEqual([zenodoFileUrl("456", "configs.tar"), zenodoFileUrl("456", "subj42-3T.json")]);
  });

  it("fetches the registry itself and reports unknown collections and phantoms", async () => {
    const routes = zenodo();
    routes.set(REGISTRY_URL, enc(JSON.stringify(registry)));
    const { fetch } = fakeFetch(routes);
    await expect(downloadRegistryPhantom("test-shapes-1", "shapes.json", { fetch })).resolves.toMatchObject({ json: readJson("shapes.json") });
    await expect(downloadRegistryPhantom("nope", "shapes.json", { fetch })).rejects.toThrow(/not in the registry/);
    await expect(downloadRegistryPhantom("test-shapes-1", "missing.json", { fetch, registry })).rejects.toThrow(/missing\.json is not in test-shapes-1/);
  });

  it("serves repeated downloads from the cache", async () => {
    const store = new Map<string, Uint8Array>();
    const cache: RegistryCache = { get: (k) => store.get(k), set: (k, v) => void store.set(k, v) };
    const first = fakeFetch(zenodo());
    await downloadRegistryPhantom("test-shapes-1", "shapes.json", { fetch: first.fetch, registry, cache });
    expect([...store.keys()].sort()).toEqual(
      ["configs.tar", "shapes.json", "shapes_B1.nii.gz", "shapes_dB0.nii.gz", "shapes_density.nii.gz"].map(
        (f) => `test-shapes-1-10.5281_zenodo.123/${f}`,
      ),
    );
    const second = fakeFetch(new Map());
    const again = await downloadRegistryPhantom("test-shapes-1", "shapes.json", { fetch: second.fetch, registry, cache });
    expect(again.files.size).toBe(3);
    expect(second.requests).toEqual([]);
  });

  it("rejects NIfTI references with a folder", async () => {
    const routes = zenodo();
    const config = JSON.parse(readJson("subj42-3T.json"));
    config.tissues.gm.density = "data/subj42.nii.gz[0]";
    routes.set(zenodoFileUrl("456", "subj42-3T.json"), enc(JSON.stringify(config)));
    await expect(downloadRegistryPhantom("test-subj-1", "subj42-3T.json", { fetch: fakeFetch(routes).fetch, registry })).rejects.toThrow(
      /plain filename/,
    );
  });
});

describe("extractFromTar", () => {
  it("finds plain, ./-prefixed and long (pax) names", () => {
    const long = `${"x".repeat(120)}.json`;
    const archive = tar({ "a.json": enc("A"), "./b.json": enc("B".repeat(600)), [long]: enc("L") });
    expect(new TextDecoder().decode(extractFromTar(archive, "a.json"))).toBe("A");
    expect(extractFromTar(archive, "b.json")?.length).toBe(600);
    expect(new TextDecoder().decode(extractFromTar(archive, long))).toBe("L");
    expect(extractFromTar(archive, "c.json")).toBeUndefined();
  });
});
