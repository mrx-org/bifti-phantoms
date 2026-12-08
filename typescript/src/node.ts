// `@mrx-org/bifti/node`: file-system helpers for Node, on top of the platform-free core.
// Paths in, paths out, as in the Python, Rust, Julia and MATLAB packages.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { loadPhantom, type LoadOptions } from "./loader.js";
import type { RegistryCache } from "./registry.js";
import { savePhantom, type SaveOptions } from "./save.js";
import type { Phantom } from "./types.js";

/**
 * Load a phantom from its JSON file. NIfTI references are resolved relative to the JSON's
 * folder (absolute paths are used as they are).
 */
export async function loadPhantomFile(path: string, options: LoadOptions = {}): Promise<Phantom> {
  const base = dirname(resolve(path));
  const json = await readFile(path, "utf8");
  return loadPhantom(json, (file) => readFile(isAbsolute(file) ? file : join(base, file)), options);
}

/**
 * Save a phantom into `dir` (created if needed) with `savePhantom` and return the path of
 * the JSON. Existing files of the same names are overwritten.
 */
export async function savePhantomToDir(
  dir: string,
  phantom: Pick<Phantom, "config" | "tissues">,
  options: SaveOptions = {},
): Promise<string> {
  const files = savePhantom(phantom, options);
  for (const [name, bytes] of files) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }
  return join(dir, options.jsonName ?? "phantom.json");
}

/** `$XDG_CACHE_HOME/bifti`, else `~/.cache/bifti` (as the MATLAB package uses). */
export function defaultCacheDir(): string {
  const xdg = process.env.XDG_CACHE_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".cache"), "bifti");
}

/**
 * A `RegistryCache` in a folder: `<dir>/<collection>-<doi>/<file>`, the layout the other
 * implementations use. Each file is written to a uniquely named temporary file next to it
 * and renamed into place, so an interrupted download never leaves a truncated file
 * behind, and concurrent downloads of the same file (in one process or several) never
 * share a temporary file or see a partly written one.
 *
 * ```ts
 * const phantom = await loadRegistryPhantom(collection, name, { cache: fileCache() });
 * ```
 */
export function fileCache(dir: string = defaultCacheDir()): RegistryCache {
  return {
    async get(key) {
      try {
        return new Uint8Array(await readFile(join(dir, key)));
      } catch (e) {
        if ((e as { code?: string }).code === "ENOENT") return undefined;
        throw e;
      }
    },
    async set(key, bytes) {
      const path = join(dir, key);
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, bytes);
        await rename(tmp, path);
      } catch (e) {
        await rm(tmp, { force: true });
        throw e;
      }
    },
  };
}
