# @mrx-org/bifti

Load, save and download [BIfTI](https://github.com/mrx-org/bifti-phantoms) MRI simulation
phantoms (a JSON plus NIfTI files) in TypeScript. It runs in the browser, in a Web Worker
and in Node.

It parses and validates the phantom JSON and reads its NIfTI files. It resolves every
tissue property to a number or a map, including `func` transforms, `reslice_to` (with
`move_to`) and the patient position. It can also save a phantom and download one from the
public catalog and registry. The only dependency is [fflate](https://github.com/101arrowz/fflate),
for gzip and zip.

```ts
import { loadPhantomFromZip, isVolume } from "@mrx-org/bifti";

const zip = await (await fetch("subj42.zip")).arrayBuffer();
const phantom = await loadPhantomFromZip(zip);

for (const tissue of phantom.tissues) {
  const { shape, data } = tissue.density;            // a map: Float32Array/Float64Array
  const t1 = isVolume(tissue.T1) ? "map" : tissue.T1; // a number or a map
  console.log(tissue.name, shape, t1);
}
console.log(phantom.grid.affine, phantom.patientPosition);
```

In Node, use paths:

```ts
import { loadRegistryPhantom } from "@mrx-org/bifti";
import { fileCache, loadPhantomFile, savePhantomToDir } from "@mrx-org/bifti/node";

const phantom = await loadPhantomFile("subj42.json");
await savePhantomToDir("out", phantom);  // out/phantom.json, out/phantom_density.nii.gz, ...

// Download from the public registry, cached in ~/.cache/bifti
const brain = await loadRegistryPhantom("<collection>", "<phantom>.json", { cache: fileCache() });
```

## Installation

```sh
npm install @mrx-org/bifti    # or: pnpm add / yarn add
```

To use unreleased changes, install the `typescript` folder of this repository. pnpm can
install a sub-folder of a git repository directly. With npm or yarn, clone the repository
and depend on the folder instead.

```sh
pnpm add "github:mrx-org/bifti-phantoms#path:/typescript"
# or, next to a checkout of this repo (run `pnpm install && pnpm build` in it first)
npm install ../bifti-phantoms/typescript
```

The package is ESM only and targets ES2022. It needs Node 18+ or a current browser.

## API at a glance

### Loading

| Item | What it is |
|------|------------|
| `loadPhantom(json, files, options?)` | Load a phantom from its JSON (text or object) and a `FileSource` for the NIfTIs. A `FileSource` is a `Map` or record from path to bytes, or a (sync or async) function `path => bytes`, e.g. a `fetch` next to the JSON. Paths are as written in the JSON. Returns `Promise<Phantom>`. |
| `loadPhantomFromZip(zip, options?)` | The same, from a zip holding the JSON and its NIfTIs (as the [registry browser](https://mrx-org.github.io/bifti-phantoms/) and `savePhantomToZip` write them). References resolve relative to the JSON inside the zip; with more than one JSON, pass `jsonName`. |
| `loadFromConfig(config, files, options?)` | Load an already parsed (maybe edited) `BiftiPhantom`. |
| `options` | `onWarning(message)` (default `console.warn`) and `maxSubsteps` (cap on the oblique `reslice_to` quadrature, default 8). |
| `Phantom` | `{ config, tissues: Tissue[], grid: { shape, affine }, patientPosition, scannerMatrix }`. Tissues keep the order of the JSON. |
| `Tissue` | `{ name, density: Volume, T1, T2, T2dash, ADC, dB0: PropertyValue, B1tx, B1rx: PropertyValue[] }`. These are `T2'`, `B1+` and `B1-` in the JSON. Units are as in [JSON.md](../JSON.md). Omitted properties take their defaults (`Infinity`, `0`, `[1]`). |
| `PropertyValue` | `number \| Volume`: a uniform value stays a number, a reference becomes a map. `isVolume(value)` tells them apart. |
| `Volume` | `{ shape: [nx, ny, nz], affine: Affine, data, imag? }`. `data` is a `Float32Array` or `Float64Array`. Voxel `(x, y, z)` is at `x + nx*(y + ny*z)` (NIfTI order, x fastest). `imag` is only there for complex `B1+`/`B1-` maps. |
| `Affine` | The upper 3 rows of the voxel -> RAS+ (mm) matrix, `[[..4], [..4], [..4]]`. |

### Saving

| Item | What it is |
|------|------------|
| `savePhantom(phantom, { jsonName?, constantThreshold? })` | The files of a self-contained phantom folder, as a `Map` from path to bytes. See [Saving](../README.md#saving). |
| `savePhantomToZip(phantom, options?)` | The same files as one deterministic zip. |
| `parsePhantom(json, { onWarning })` / `stringifyPhantom(config)` / `toPhantomJson(config)` | Read and validate just the JSON into a `BiftiPhantom` (no NIfTI I/O), and write it back. Unknown top-level and tissue fields are kept in `unknown` and written back. `referencedFiles(config)` lists the NIfTIs a phantom needs. |
| `writeNifti(volume)` / `writeNiftiStack(volumes, shape, affine)` | The deterministic NIfTI-1 writer behind `savePhantom`. |

### Catalog and registry

| Item | What it is |
|------|------------|
| `loadCatalog()` / `loadRegistry()` | Fetch `catalog.json` (display label -> collection name) and `registry.json` (collection name -> Zenodo record) from GitHub. |
| `flattenPhantoms(collection.phantoms)` | Every phantom filename of a collection, with groups flattened. |
| `loadRegistryPhantom(collection, name, options?)` | Download a phantom and load it. `collection` is a registry name (a catalog value), not a label. |
| `downloadRegistryPhantom(collection, name, options?)` | Only download: `{ json, files }`, ready for `loadPhantom`. |
| options | `fetch` (default `globalThis.fetch`), `registry` (skips fetching it again) and `cache`, a `RegistryCache` that keeps downloads between calls. |

### Node (`@mrx-org/bifti/node`)

| Item | What it is |
|------|------------|
| `loadPhantomFile(path, options?)` | Load a phantom JSON from disk, with NIfTIs relative to it. |
| `savePhantomToDir(dir, phantom, options?)` | `savePhantom` into a folder; returns the path of the JSON. |
| `fileCache(dir?)` | A `RegistryCache` in a folder, `~/.cache/bifti` by default. |

### Lower level

| Item | What it is |
|------|------------|
| `parseNifti(bytes)` / `niftiVolume(nifti, index)` | Read a NIfTI-1 file (`.nii` or `.nii.gz`, either byte order) and one of its sub-volumes. |
| `parseFunc(func)` / `applyFunc(func, volume)` | Parse a `func` with the spec grammar (never `eval`ed) / apply it to a map. |
| `patientToScanner(position?)`, `toScannerAffine(affine, position?)`, `scannerAffine(phantom, volume)` | The patient position ([NIFTI.md](../NIFTI.md#patient-position)): the RAS+ -> scanner rotation and the voxel -> scanner affine. No position means FFS, the identity. |
| `placedAffine(resliceTo)` | The affine of a `reslice_to` grid after `move_to`. |
| `transferables(phantom)` | The typed-array buffers of a loaded phantom, for `postMessage(phantom, transferables(phantom))`. |
| `buildResampler`, `resamplePlain`, `resampleWeighted`, `densityWeight` | The resampler used for `reslice_to`, for your own grids. |

Everything a load returns is plain data (objects, arrays, typed arrays), so it survives
`structuredClone` and `postMessage` from a Web Worker unchanged.

## Grid and resampling

As in the Python, Julia and MATLAB packages, every map of a tissue ends up on one grid.
That is `reslice_to` if the phantom has one (placed by `move_to`), otherwise the tissue's
density grid. `phantom.grid` is that grid; for a phantom without `reslice_to`, it is the
first tissue's density grid. Resampling follows the approach all implementations share,
density-weighted footprint averaging (see [Reslicing](../README.md#reslicing)). It is a
port of the Python code. The tests compare every example phantom with the Python package
to 1e-9, including an oblique and a permuted `reslice_to`.

A `func` acts on the resampled map, as in the other packages.

Maps that are not resampled share their `data` with the cache of the load: several
tissues that reference one sub-volume get the same array. Treat volumes as read-only.

## Use in a Web Worker

```ts
// worker.ts
import { loadPhantomFromZip, transferables } from "@mrx-org/bifti";

self.onmessage = async (e: MessageEvent<ArrayBuffer>) => {
  const phantom = await loadPhantomFromZip(e.data, { onWarning: (m) => self.postMessage({ warning: m }) });
  self.postMessage({ phantom }, { transfer: transferables(phantom) });
};
```

When the JSON and the NIfTIs are hosted separately (e.g. on Zenodo), pass a function:

```ts
const base = "https://example.org/subj42/";
const phantom = await loadPhantom(
  await (await fetch(base + "subj42-3T.json")).text(),
  async (path) => (await fetch(base + path)).arrayBuffer(),
);
```

## How it differs from the other packages

The format is the same everywhere. These choices are specific to TypeScript:

- **Element types:** a uniform value stays a number instead of a filled array. Maps are
  `Float32Array` when the NIfTI's type fits in float32, also after a `func`. They are
  `Float64Array` for wider or scaled types and after resampling. Saving keeps that type (float32 or float64, complex64 or
  complex128), like the Rust crate; Python, Julia and MATLAB always save float64.
- **Bytes in, bytes out:** the core reads and writes bytes, not paths, so it runs without
  a file system. `savePhantom` returns the files, and registry downloads are only kept if
  you pass a `cache`. The `/node` entry adds paths and a cache folder.
- **Affine:** taken from the sform if `sform_code > 0`, else from the qform, else from the
  voxel sizes, with a warning. The other packages take the sform rows whatever the code
  says. For files that follow [NIFTI.md](../NIFTI.md) (sform set), there is no difference.
- **Lenient NIfTI reading:** a 3-D file counts as one volume, and gzip is detected from
  the content, not the file name.
- **Registry lookup:** a phantom JSON is looked up in `configs.tar` first, then as a file
  of the record, as [REGISTRY.md](../REGISTRY.md#lookup-order) specifies. The Python,
  Rust and Julia packages try the file first.

## Development

```sh
pnpm install
pnpm check   # type-check: the core without Node types, the /node entry, the tests
pnpm test    # vitest
pnpm build   # tsc -> dist/
```

The tests read the example phantoms in
[`python/bifti/examples/data`](../python/bifti/examples/data).
`test/fixtures/reference.json` and `reference_write.json` hold what the Python package
loads from the examples and what it saves. Regenerate them with
[`test/fixtures/make_reference.py`](test/fixtures/make_reference.py) when the example data
or the Python package changes.

Releases go to npm; see [RELEASING.md](../RELEASING.md).
