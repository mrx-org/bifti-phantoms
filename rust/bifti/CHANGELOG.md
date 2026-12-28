# Changelog

All notable changes to the `bifti` Rust crate are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the crate uses
[semantic versioning](https://semver.org/) (independent of the BIfTI format version).

## [0.5.0] - 2026-12-28

### Added

- Feature `download` (on by default): `Catalog::load`, `Registry::load`,
  `Registry::load_registry_phantom` and `Error::UreqError`, with the dependencies `ureq`,
  `tar` and `urlencoding`. The registry and catalog types stay available without it.
- Feature `schemars` (on by default): `schemars::JsonSchema` for the registry and catalog
  types.

### Changed

- **Breaking:** with `default-features = false`, downloading and the `JsonSchema`
  implementations are no longer included; enable `download` and `schemars` to keep them.
  Nothing changes with the default features.

## [0.4.1] - 2026-12-08

### Fixed

- `Registry::load_registry_phantom` writes every cached file (the phantom JSON,
  `configs.tar` and each NIfTI) atomically: into a uniquely named temporary file in the
  same directory, then renamed into place. Two concurrent calls for the same uncached
  phantom (threads or processes sharing `cache_dir`) could see a file that the other one
  was still writing and fail with e.g. `json error: EOF while parsing a value`, and an
  interrupted download left a truncated file behind that counted as cached for good.
  Truncated files from earlier versions stay in existing caches; delete the cache once.

## [0.4.0] - 2026-11-18

### Added

- `ResliceTo::move_to` (`reslice_to.move_to` in the JSON) and the `MoveTo` enum: place the
  resampled grid independently of where it was sampled - `MoveTo::Center` (voxel
  `resolution / 2` at the origin) or `MoveTo::Affine` (an explicit 3x4 affine). Every
  loaded `Volume` carries the placed affine, returned by `ResliceTo::placed_affine()`
  (unchanged without `move_to`). A `move_to` affine with a different voxel size than
  `affine` warns that the phantom is stretched.
- `ResliceTo::new(affine, resolution)`, a target grid without `move_to`.

### Changed

- **Breaking:** `ResliceTo` has the new public field `move_to`, so struct literals need
  `move_to: None` (or use `ResliceTo::new`). It also derives `PartialEq` now.

## [0.3.0] - 2026-10-28

### Changed

- **Breaking:** `Phantom::save(out_dir, json_name, constant_threshold)` takes an
  `Option<f64>`: with `Some(threshold)`, a map is stored as a constant when its RMS
  deviation from the real part of its mean (its standard deviation, for a real map) is at
  most the threshold. `None` or a negative value keeps the old behaviour; `density` always
  stays a map.
- **Breaking:** `Phantom::save` prefixes every NIfTI with the name of the JSON file
  (`phantom_density.nii.gz`, `phantom_B1plus_0.nii.gz`, ... for `phantom.json`), so several
  phantoms can be saved into one directory without overwriting each other's maps.

## [0.2.0] - 2026-10-28

### Changed

- **Breaking:** `Phantom::load(path, max_substeps)` and
  `Phantom::load_from_config(config, base_dir, max_substeps)` take the cap on quadrature
  samples per axis used when an oblique `reslice_to` is resampled, previously fixed at 8.
  Pass `bifti::DEFAULT_MAX_SUBSTEPS` for the old behaviour.
- Resampling onto an oblique `reslice_to` now warns (through `tracing` with the `tracing`
  feature, on stderr otherwise): the result is averaged by approximate midpoint quadrature
  instead of the exact box average used for axis-aligned grids. The warning says when
  `max_substeps` leaves the quadrature under-sampled, so the result may alias
  ([#23](https://github.com/mrx-org/bifti-phantoms/issues/23)).

### Added

- `DEFAULT_MAX_SUBSTEPS` (8).

## [0.1.0] - 2026-10-27

Initial release on crates.io.

### Added

- `Phantom::load` / `load_from_config`: load a phantom JSON and every NIfTI it references
  into one `Tissue` of `Volume`s per tissue, keeping each NIfTI's element type (including
  complex `B1+`/`B1-` maps), with `func` value mappings applied.
- Density-weighted footprint resampling onto `reslice_to`.
- `Phantom::save`, `Volume::save_nifti` / `save_nifti_stack`: deterministic NIfTI-1 output.
- `BiftiPhantom::load` / `.save`: parse and write just the phantom JSON, keeping unknown
  fields so files round-trip.
- Registry access: `Catalog::load`, `Registry::load`, `Registry::load_registry_phantom`.
- Optional `tracing` feature with spans for downloading, NIfTI loading and `func`
  evaluation.
