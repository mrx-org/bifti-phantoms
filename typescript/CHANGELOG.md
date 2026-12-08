# Changelog

All notable changes to the `@mrx-org/bifti` TypeScript package are documented here. The
format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package
uses [semantic versioning](https://semver.org/) (independent of the BIfTI format version).

## [0.1.1] - 2026-12-08

### Fixed

- `fileCache` names its temporary files with a random UUID instead of the time in
  milliseconds. Two concurrent writes of the same cache file in one process (e.g. two
  `loadRegistryPhantom` calls for the same uncached phantom) could share a temporary
  file, so the cached file could end up mixed from both writes or the second rename
  failed. A failed write now also removes its temporary file.

## [0.1.0] - 2026-12-07

First release.

### Added

- Loading: `loadPhantom` (JSON plus any `FileSource`), `loadPhantomFromZip` and
  `loadFromConfig`. They cover `func` transforms, complex `B1+`/`B1-`, `reslice_to` with
  `move_to` (density-weighted footprint averaging, a port of the Python resampler) and
  the patient position. Uniform values stay numbers; loaded phantoms are plain data that
  can be posted from a Web Worker (`transferables`).
- Saving: `savePhantom` and `savePhantomToZip`, with the layout of the other
  implementations and `constantThreshold`. They are backed by a deterministic NIfTI-1
  writer (`writeNifti`, `writeNiftiStack`) whose headers are byte-identical to the
  other writers'. Maps keep their element type.
- The phantom JSON on its own: `parsePhantom`, `toPhantomJson` and `stringifyPhantom`.
  Unknown top-level and tissue fields round-trip.
- Catalog and registry: `loadCatalog`, `loadRegistry`, `flattenPhantoms`,
  `loadRegistryPhantom` and `downloadRegistryPhantom`, based on `fetch`, with an optional
  `RegistryCache`.
- `@mrx-org/bifti/node`: `loadPhantomFile`, `savePhantomToDir` and `fileCache`
  (`~/.cache/bifti`).
