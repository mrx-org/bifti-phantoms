# Changelog

All notable changes to the `bifti` Python package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package uses
[semantic versioning](https://semver.org/) (independent of the BIfTI format version).

## [0.4.1] - 2026-12-08

### Fixed

- `load_registry_phantom` writes every cached file (the phantom JSON, `configs.tar` and
  each NIfTI) atomically: into a uniquely named temporary file in the same directory, then
  renamed into place. Two concurrent calls for the same uncached phantom (threads or
  processes) could read a file the other one was still writing, and an interrupted
  download left a truncated file behind that counted as cached for good. Truncated files
  from earlier versions stay in existing caches; delete the cache once.

## [0.4.0] - 2026-11-18

### Added

- `ResliceTo.move_to` (`reslice_to.move_to` in the JSON): place the resampled grid
  independently of where it was sampled - `"center"` (voxel `resolution // 2` at the
  origin) or an explicit 3x4 affine. `ResliceTo.placed_affine()` returns the resulting
  affine, and `NumpyTissue.affine` is now that placed affine (unchanged without
  `move_to`).

## [0.3.1] - 2026-11-11

### Changed

- Widened the supported versions to what the test suite passes on: Python `>=3.10`
  (was `>=3.12`; tested up to 3.15), `numpy>=1.21.3` (was `>=2.5.1`; NumPy 1.x and 2.x),
  `nibabel>=5.2` (was `>=5.4.2`; older releases break under NumPy 2), `requests>=2.20`
  (was `>=2.34.2`) and the `torch` extra `torch>=2.0` (was `>=2.13.0`).
- The `dev` and `examples` dependency groups have lower floors too, so the locked
  environment also resolves on Python 3.10 and 3.11.

## [0.3.0] - 2026-10-28

### Added

- `NumpyPhantom.save(..., constant_threshold=...)`: store a map as a constant when its RMS
  deviation from the real part of its mean (its standard deviation, for a real map) is at
  most the threshold. `None` (the default) or a negative value disables it; `density`
  always stays a map.

### Changed

- **Breaking:** `NumpyPhantom.save` prefixes every NIfTI with the name of the JSON file
  (`phantom_density.nii.gz`, `phantom_B1plus_0.nii.gz`, ... for `phantom.json`), so several
  phantoms can be saved into one directory without overwriting each other's maps.
- Complex NIfTI data is loaded, resliced and saved as `complex128` instead of losing its
  imaginary part. `B1_tx` / `B1_rx` are complex when their NIfTIs are; a complex `density`,
  `T1`, `T2`, `T2'`, `ADC` or `dB0` raises `ValueError`.

## [0.2.1] - 2026-10-28

### Security

- `func` expressions of transformed references are now parsed against the grammar of
  `JSON.md` and evaluated from the resulting tree instead of being passed to `eval`, so
  loading an untrusted phantom can no longer execute code. Anything outside the grammar
  raises `ValueError`.

## [0.2.0] - 2026-10-28

### Added

- `max_substeps` keyword on `NumpyPhantom.load`, `NumpyPhantom.load_from_config` and
  `load_tissue` (default 8): the cap on quadrature samples per axis used when an oblique
  `reslice_to` is resampled, previously only settable through `Resampler.build`.
- `Resampler.weight_sum` / `resample_weighted` accept a `(C, X, Y, Z)` weight, one per
  channel, so a 4-D phantom NIfTI (one density per tissue) goes through a single call
  ([#23](https://github.com/mrx-org/bifti-phantoms/issues/23)).
- `ObliqueResampleWarning` and `Resampler.capped`.

### Changed

- Resampling onto an oblique grid now emits an `ObliqueResampleWarning`: the result is
  averaged by approximate midpoint quadrature instead of the exact box average used for
  axis-aligned grids. The warning says when `max_substeps` leaves the quadrature
  under-sampled, so the result may alias
  ([#23](https://github.com/mrx-org/bifti-phantoms/issues/23)).
- A weight whose shape matches neither the source grid nor `(C, *source grid)` now raises
  `ValueError` instead of failing inside the contraction.

## [0.1.0] - 2026-10-27

Initial release on PyPI.

### Added

- `NumpyPhantom.load` / `load_from_config`: load a phantom JSON and every NIfTI it
  references into one `NumpyTissue` per tissue, with property defaults and `func` value
  mappings applied.
- Density-weighted footprint resampling onto `reslice_to`, using torch when it is installed
  and NumPy otherwise (`BIFTI_RESAMPLE_BACKEND=numpy|torch`).
- `NumpyPhantom.save`: save a loaded phantom as a deterministic, self-contained folder
  (float64 NIfTIs plus JSON; `func` mappings baked in, no `reslice_to`).
- `BiftiPhantom.load` / `.save`: parse and write just the phantom JSON.
- Patient positions (`patient_to_scanner`, `to_scanner_affine`).
- Registry access: `load_catalog`, `load_registry`, `load_registry_phantom` (cached Zenodo
  downloads).
