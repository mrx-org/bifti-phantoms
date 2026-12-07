// The public catalog and registry (../../REGISTRY.md): list what is published and download
// a phantom - its JSON and every NIfTI it references - from Zenodo. Uses `fetch` only, so
// it runs in a browser, a Web Worker or Node (18+).

import { loadPhantom, type FileBytes, type LoadOptions } from "./loader.js";
import { parsePhantom, referencedFiles } from "./phantom.js";
import type { Phantom } from "./types.js";

export const REGISTRY_URL = "https://raw.githubusercontent.com/mrx-org/bifti-phantoms/refs/heads/main/registry.json";
export const CATALOG_URL = "https://raw.githubusercontent.com/mrx-org/bifti-phantoms/refs/heads/main/catalog.json";

/** The discovery list: display label -> immutable registry collection name, in display order. */
export type Catalog = Record<string, string>;

/** The immutable archive: collection name (`<author>-<name>-<number>`) -> collection. */
export type Registry = Record<string, Collection>;

/** A registered Zenodo record and the phantom JSONs it contains. */
export interface Collection {
  description: string;
  keywords?: string[];
  authors: Author[];
  /** SPDX license identifier, e.g. `CC-BY-4.0`. */
  license: string;
  /** Immutable Zenodo version DOI, e.g. `10.5281/zenodo.1234568`. */
  doi: string;
  phantoms: PhantomEntry[];
}

/** A phantom JSON filename, or a named group of further entries. */
export type PhantomEntry = string | PhantomGroup;

export interface PhantomGroup {
  group: string;
  description?: string;
  /** A filename (somewhere in this group) that represents it. */
  default?: string;
  phantoms: PhantomEntry[];
}

export interface Author {
  /** Conventionally "Family, Given". */
  name: string;
  orcid?: string;
  email?: string;
  affiliation?: string;
}

export interface FetchOptions {
  /** The `fetch` to use; default `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
}

/**
 * Stores downloaded files between calls. Keys look like
 * `<collection>-<doi with / as _>/<filename>`, as the other implementations lay out their
 * cache folders; the DOI makes every key immutable. `@mrx-org/bifti/node` has a folder-based one.
 */
export interface RegistryCache {
  get(key: string): FileBytes | undefined | Promise<FileBytes | undefined>;
  set(key: string, bytes: Uint8Array): void | Promise<void>;
}

export interface RegistryPhantomOptions extends FetchOptions {
  /** The registry to look the collection up in; default: `loadRegistry()`. */
  registry?: Registry;
  /** Where downloads are kept between calls; default: nothing is kept. */
  cache?: RegistryCache;
}

/** A downloaded registry phantom: the JSON text and its NIfTIs, ready for `loadPhantom`. */
export interface DownloadedPhantom {
  json: string;
  files: Map<string, Uint8Array>;
}

/** Download the latest catalog.json from GitHub. */
export async function loadCatalog(options: FetchOptions = {}): Promise<Catalog> {
  return JSON.parse(text(await get(CATALOG_URL, options))) as Catalog;
}

/** Download the latest registry.json from GitHub. */
export async function loadRegistry(options: FetchOptions = {}): Promise<Registry> {
  return JSON.parse(text(await get(REGISTRY_URL, options))) as Registry;
}

/** Every phantom filename in a (possibly nested) `phantoms` list, depth-first. */
export function flattenPhantoms(entries: readonly PhantomEntry[]): string[] {
  const files: string[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") files.push(entry);
    else files.push(...flattenPhantoms(entry.phantoms ?? []));
  }
  return files;
}

/** The record id of a Zenodo version DOI (`10.5281/zenodo.<id>`). */
export function zenodoRecordId(doi: string): string {
  const m = /zenodo\.(\d+)$/.exec(doi);
  if (!m) throw new Error(`Not a Zenodo DOI: ${JSON.stringify(doi)}`);
  return m[1];
}

/** The download URL of a file in a Zenodo record. */
export function zenodoFileUrl(recordId: string, filename: string): string {
  return `https://zenodo.org/api/records/${recordId}/files/${encodeURIComponent(filename)}/content`;
}

/**
 * Download a registry phantom: its JSON and every NIfTI it references. `collection` is an
 * immutable registry name (a catalog value or a registry key), not a catalog label. The
 * JSON is looked up as REGISTRY.md says: in the record's `configs.tar` first, else as a
 * file of the record.
 */
export async function downloadRegistryPhantom(
  collection: string,
  name: string,
  options: RegistryPhantomOptions = {},
): Promise<DownloadedPhantom> {
  const registry = options.registry ?? (await loadRegistry(options));
  if (!Object.prototype.hasOwnProperty.call(registry, collection)) {
    throw new Error(`${JSON.stringify(collection)} is not in the registry`);
  }
  const { doi } = registry[collection];
  const recordId = zenodoRecordId(doi);
  const prefix = `${collection}-${doi.replaceAll("/", "_")}/`;

  const cached = async (filename: string, download: () => Promise<Uint8Array>): Promise<Uint8Array> => {
    const hit = await options.cache?.get(prefix + filename);
    if (hit !== undefined) return hit instanceof Uint8Array ? hit : new Uint8Array(hit);
    const bytes = await download();
    await options.cache?.set(prefix + filename, bytes);
    return bytes;
  };

  const jsonBytes = await cached(name, async () => {
    let archiveError: unknown;
    try {
      const archive = await cached("configs.tar", () => get(zenodoFileUrl(recordId, "configs.tar"), options));
      const member = extractFromTar(archive, name);
      if (member) return member;
    } catch (e) {
      archiveError = e;
    }
    try {
      return await get(zenodoFileUrl(recordId, name), options);
    } catch (e) {
      const why = archiveError ? `configs.tar: ${String(archiveError)}` : "not in configs.tar";
      throw new Error(`${name} is not in ${collection} (${why}; direct: ${String(e)})`);
    }
  });
  const json = text(jsonBytes);

  const files = new Map<string, Uint8Array>();
  for (const file of referencedFiles(parsePhantom(json, { onWarning: () => {} }))) {
    // Zenodo records are flat, and NIfTIs live next to the JSON (JSON.md).
    if (file.includes("/") || file.includes("\\")) {
      throw new Error(`NIfTI reference ${JSON.stringify(file)} must be a plain filename next to the phantom JSON`);
    }
    files.set(file, await cached(file, () => get(zenodoFileUrl(recordId, file), options)));
  }
  return { json, files };
}

/** `downloadRegistryPhantom`, then `loadPhantom`. */
export async function loadRegistryPhantom(
  collection: string,
  name: string,
  options: RegistryPhantomOptions & LoadOptions = {},
): Promise<Phantom> {
  const { json, files } = await downloadRegistryPhantom(collection, name, options);
  return loadPhantom(json, files, options);
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

async function get(url: string, options: FetchOptions): Promise<Uint8Array> {
  const fetch = options.fetch ?? globalThis.fetch;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return new Uint8Array(await res.arrayBuffer());
}

function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/**
 * The bytes of `filename` in an (uncompressed) tar archive, or `undefined`. Reads ustar
 * names with their prefix, and pax / GNU long names.
 */
export function extractFromTar(archive: Uint8Array, filename: string): Uint8Array | undefined {
  const field = (offset: number, length: number) => {
    const bytes = archive.subarray(offset, offset + length);
    const end = bytes.indexOf(0);
    return text(end < 0 ? bytes : bytes.subarray(0, end));
  };
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= archive.length) {
    if (archive.subarray(offset, offset + 512).every((b) => b === 0)) break; // end of archive
    const size = Number.parseInt(field(offset + 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(archive[offset + 156]);
    const body = archive.subarray(offset + 512, offset + 512 + size);
    const magic = field(offset + 257, 6);
    const prefix = magic.startsWith("ustar") ? field(offset + 345, 155) : "";
    const name = longName ?? (prefix ? `${prefix}/${field(offset, 100)}` : field(offset, 100));
    longName = undefined;

    if (type === "x") {
      longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(text(body))?.[1];
    } else if (type === "L") {
      longName = text(body).replace(/\0+$/, "");
    } else if ((type === "0" || type === "\0") && name.replace(/^\.\//, "") === filename) {
      return body.slice();
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return undefined;
}
