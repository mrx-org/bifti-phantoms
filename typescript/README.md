# @mrx-org/bifti

A TypeScript reader for the [BIfTI phantom format](https://github.com/mrx-org/bifti-phantoms/blob/main/SPEC.md):
parse the phantom JSON, read its NIfTI files and resolve every tissue property to a
number or a map, including `func` transforms, `reslice_to` (with `move_to`) and the
patient position.

It runs anywhere: browser, Web Worker, Node. The core uses no Node or DOM API; files
come in as bytes (`ArrayBuffer`/`Uint8Array`), and the only dependency is
[fflate](https://github.com/101arrowz/fflate) for gzip and zip.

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

## API at a glance

| Item | What it is |
|------|------------|
| `loadPhantom(json, files, options?)` | Load a phantom from its JSON (text or object) and a `FileSource` for the NIfTIs: a `Map`/record of path to bytes, or a (sync or async) function `path => bytes`, e.g. a `fetch` next to the JSON. Paths are as written in the JSON. Returns `Promise<Phantom>`. |
| `loadPhantomFromZip(zip, options?)` | Same from a zip holding the JSON and its NIfTIs (as the [registry browser](https://mrx-org.github.io/bifti-phantoms/) downloads them). References resolve relative to the JSON inside the zip; with more than one JSON pass `jsonName`. |
| `loadFromConfig(config, files, options?)` | Load an already parsed (maybe edited) `BiftiPhantom`. |
| `options` | `onWarning(message)` (default `console.warn`), `maxSubsteps` (oblique `reslice_to` quadrature cap, default 8). |
| `Phantom` | `{ config, tissues: Tissue[], grid: { shape, affine }, patientPosition, scannerMatrix }`. Tissues keep the order of the JSON. |
| `Tissue` | `{ name, density: Volume, T1, T2, T2dash, ADC, dB0: PropertyValue, B1tx, B1rx: PropertyValue[] }` (`T2'`, `B1+`, `B1-` in the JSON). Units as in [JSON.md](../JSON.md). Omitted properties take their defaults (`Infinity`, `0`, `[1]`). |
| `PropertyValue` | `number \| Volume`: a uniform value stays a number, a reference becomes a map. `isVolume(value)` tells them apart. |
| `Volume` | `{ shape: [nx, ny, nz], affine: Affine, data, imag? }`. `data` is a `Float32Array` or `Float64Array`, voxel `(x, y, z)` at `x + nx*(y + ny*z)` (NIfTI order, x fastest). `imag` only for complex `B1+`/`B1-` maps. |
| `Affine` | Upper 3 rows of the voxel -> RAS+ (mm) matrix, `[[..4], [..4], [..4]]`. |
| `parsePhantom(json, { onWarning })` | Parse and validate just the JSON into a `BiftiPhantom` (no NIfTI I/O). `referencedFiles(config)` lists the NIfTIs it needs. |
| `parseNifti(bytes)` / `niftiVolume(nifti, index)` | Read a NIfTI-1 file (`.nii` or `.nii.gz`, either byte order) and one of its sub-volumes. |
| `parseFunc(func)` / `applyFunc(func, volume)` | Parse a `func` with the spec grammar (never `eval`ed) / apply it to a map. |
| `patientToScanner(position?)`, `toScannerAffine(affine, position?)`, `scannerAffine(phantom, volume)` | Patient position ([NIFTI.md](../NIFTI.md#patient-position)): the RAS+ -> scanner rotation and the voxel -> scanner affine. No position means FFS, the identity. |
| `placedAffine(resliceTo)` | The affine of a `reslice_to` grid after `move_to`. |
| `transferables(phantom)` | The typed-array buffers of a loaded phantom, for `postMessage(phantom, transferables(phantom))`. |
| `buildResampler`, `resamplePlain`, `resampleWeighted`, `densityWeight` | The resampler used for `reslice_to`, for your own grids. |

Everything a load returns is plain data (objects, arrays, typed arrays), so it survives
`structuredClone` and `postMessage` from a Web Worker unchanged.

### Grid and resampling

Like the Python, Julia and MATLAB readers, every map of a tissue ends up on one grid:
`reslice_to` if the phantom has one (placed by `move_to`), otherwise the tissue's density
grid. `phantom.grid` is that grid (for a phantom without `reslice_to`, the first tissue's
density grid). Resampling follows the shared approach of all implementations
(density-weighted footprint averaging, see [Reslicing](../README.md#reslicing)) and is a
port of the Python code: the tests compare every example phantom, including an oblique
and a permuted `reslice_to`, with the Python reader to 1e-9.

A `func` acts on the resampled map, as in the other readers.

Maps that are not resampled share their `data` with the cache of the load (several
tissues referencing one sub-volume get the same array): treat volumes as read-only.

## Use in a Web Worker

```ts
// worker.ts
import { loadPhantomFromZip, transferables } from "@mrx-org/bifti";

self.onmessage = async (e: MessageEvent<ArrayBuffer>) => {
  const phantom = await loadPhantomFromZip(e.data, { onWarning: (m) => self.postMessage({ warning: m }) });
  self.postMessage({ phantom }, { transfer: transferables(phantom) });
};
```

With the JSON and the NIfTIs hosted separately (e.g. on Zenodo), pass a function:

```ts
const base = "https://example.org/subj42/";
const phantom = await loadPhantom(
  await (await fetch(base + "subj42-3T.json")).text(),
  async (path) => (await fetch(base + path)).arrayBuffer(),
);
```

## Installation

Not published to npm yet. Install it from git (pnpm can install a sub-folder of a repo) or from a
local checkout:

```sh
pnpm add "github:mrx-org/bifti-phantoms#path:/typescript"
# or, next to a checkout of this repo
pnpm add file:../bifti-phantoms/typescript
```

Installing from git builds `dist/` through the `prepare` script. A `file:` dependency uses
the folder as is, so run `pnpm install && pnpm build` in it first.

## Development

```sh
pnpm install
pnpm check   # type-check the sources (ES + WebWorker libs only, no Node types) and the tests
pnpm test    # vitest
pnpm build   # tsc -> dist/
```

The tests read the example phantoms in
[`python/bifti/examples/data`](../python/bifti/examples/data).
`test/fixtures/reference.json` holds what the Python reader loads from them; regenerate
it with [`test/fixtures/make_reference.py`](test/fixtures/make_reference.py) when the
example data or the Python loader changes.

## Differences from the other readers

- Read-only: no saving, no catalog or registry access (the
  [registry browser](../docs/bifti.js) has the latter for the browser).
- Uniform values stay numbers instead of being expanded to full arrays.
- Voxel order is the NIfTI order (x fastest), not row-major.
- The affine comes from the sform if `sform_code > 0`, else from the qform, else from
  the voxel sizes (the other readers always take the sform rows).
- NIfTI-1 only (as [NIFTI.md](../NIFTI.md) requires); a 3-D file counts as one volume.
