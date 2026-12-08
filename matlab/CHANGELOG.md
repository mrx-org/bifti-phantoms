# Changelog

All notable changes to the MATLAB / Octave `+bifti` package are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package uses
[semantic versioning](https://semver.org/) (independent of the BIfTI format version). The
package is not published anywhere; the version is recorded in `+bifti/Contents.m`, so
`ver bifti` reports it.

## [0.4.1] - 2026-12-08

### Fixed

- `bifti.loadRegistryPhantom` writes every cached file to a uniquely named temporary
  file next to it and renames it into place. Downloads used one fixed `<file>.part`
  name, so two sessions or `parfor` workers downloading the same file wrote into the
  same temporary file, and the JSON extracted from `configs.tar` was copied straight
  to its cached name; either could leave a partly written file in the cache.

## [0.4.0] - 2026-11-18

### Added

- `reslice_to.move_to`: place the resampled grid independently of where it was sampled -
  `'center'` (voxel `floor(resolution / 2)` at the origin) or an explicit 3x4 affine.
  `bifti.readPhantom` / `bifti.writePhantom` read and write it as `resliceTo.moveTo`, the
  new `bifti.placedAffine(resliceTo)` returns the resulting affine, and every tissue's
  `affine` from `bifti.loadPhantom` is that placed affine (unchanged without `move_to`). A
  `move_to` affine with a different voxel size than `affine` warns
  (`bifti:moveToStretches`) that the phantom is stretched.

## [0.3.0] - 2026-10-28

### Added

- `bifti.savePhantom(..., 'ConstantThreshold', t)`: store a map as a constant when its RMS
  deviation from the real part of its mean (its standard deviation, for a real map) is at
  most the threshold. `[]` (the default) or a negative value disables it; `density` always
  stays a map.

### Changed

- **Breaking:** `bifti.savePhantom` prefixes every NIfTI with the name of the JSON file
  (`phantom_density.nii.gz`, `phantom_B1plus_0.nii.gz`, ... for `phantom.json`), so several
  phantoms can be saved into one folder without overwriting each other's maps.

## [0.2.0] - 2026-10-28

### Added

- `bifti.loadPhantom(..., 'MaxSubsteps', n)` (default 8): the cap on quadrature samples per
  axis used when an oblique `reslice_to` is resampled, previously fixed at 8.

### Changed

- Resampling onto an oblique `reslice_to` now warns: the result is averaged by approximate
  midpoint quadrature instead of the exact box average used for axis-aligned grids. The
  warning is `bifti:obliqueResample`, or `bifti:obliqueResampleCapped` when `MaxSubsteps`
  leaves the quadrature under-sampled, so the result may alias
  ([#23](https://github.com/mrx-org/bifti-phantoms/issues/23)).

## [0.1.0] - 2026-10-12

The package as it stood before it was versioned: the MATLAB/Octave implementation
([#26](https://github.com/mrx-org/bifti-phantoms/pull/26)) and saving
([#29](https://github.com/mrx-org/bifti-phantoms/pull/29)). Never tagged.

### Added

- `bifti.readPhantom` / `bifti.writePhantom`: parse and write the phantom JSON, keeping
  unknown fields so files round-trip.
- `bifti.loadPhantom`: load every referenced NIfTI, including complex `B1+`/`B1-` maps and
  `func` value mappings, with density-weighted footprint resampling onto `reslice_to`.
- `bifti.savePhantom`: save a loaded phantom as a deterministic, self-contained folder.
- Patient positions (`bifti.scannerMatrix`, `bifti.scannerAffine`).
- Registry access: `bifti.loadCatalog`, `bifti.loadRegistry`, `bifti.loadRegistryPhantom`
  and `bifti.flattenPhantoms`.
