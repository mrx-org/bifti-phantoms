"""Fully automated pipeline that builds the endres-brainweb-001 payload (1mm)
from the published endres-brainweb_highres-001 Zenodo record (0.5mm).

(These collections used to be called collection-brainweb-1mm and
collection-brainweb before the registry v1 naming.)

endres-brainweb_highres-001 only ever reslices its native 0.5mm NIfTI data on
load (via `reslice_to`), so even its 1mm/2mm variants require downloading the
full 0.5mm volumes. This script:

1. Looks up the source collection's DOI in registry.json and downloads every
   file in that Zenodo record (NIfTIs + configs.tar), caching them so re-runs
   don't re-download.
2. Downsamples every NIfTI by a factor of 2 (averaging non-overlapping 2x2x2
   voxel blocks: 0.5mm -> 1mm), writing the result as float32 to keep files
   small, on the centered grid of native_1mm_grid().
3. Rewrites configs.tar (see rewrite_config()):
   - the native-0.5mm configs are dropped (that data no longer exists in this
     collection);
   - the 3D 1mm configs have their `reslice_to` removed: it is the full 1mm
     grid, which the downsampled data now is natively;
   - the 2D 1mm configs (`-tra/-cor/-sag`) keep their single-slice
     `reslice_to`, which selects the slice. Its in-plane grid lies exactly on
     the native 1mm voxels and the 8mm slab is centred at world 0, so the
     source's grid is reused unchanged;
   - the 2mm configs (3D and 2D) are left as-is: they still resample, now from
     the 1mm data, since the NIfTI files they reference were overwritten in
     place.
   The result is checked (check_rewritten_configs()) before it is written:
   every 2D config has a one-slice `reslice_to`, no 3D 1mm config has one.

Deps: requests, numpy, nibabel.

Usage:
    python generate_1mm.py <target_dir>
    python generate_1mm.py --configs-only <target_dir>   # only configs.tar
    python generate_1mm.py --check-configs <configs.tar> # check an existing tar

Writes into <target_dir>: every downsampled `*.nii.gz` plus the rewritten
`configs.tar`. Upload everything in <target_dir> (except `.download-cache/`)
to the Zenodo record of endres-brainweb-001. With --configs-only only the
source configs.tar is downloaded and only configs.tar is written: enough to
fix the configs of a published record whose NIfTIs are unchanged.

Also see `derive_registry_entry()` / `--print-registry-entry`, which builds
the registry.json entry for the 1mm collection from the source entry (with a
placeholder DOI - replace it with the real one once the record is published).
"""

from __future__ import annotations

import argparse
import io
import json
import math
import re
import tarfile
from pathlib import Path
from urllib.parse import quote

import nibabel
import numpy as np
import requests

REPO_ROOT = Path(__file__).resolve().parents[2]
REGISTRY_JSON = REPO_ROOT / "registry.json"

# A Zenodo version DOI ("10.5281/zenodo.<id>") embeds the record id; see REGISTRY.md.
ZENODO_RECORD_URL = "https://zenodo.org/api/records/{record_id}"
ZENODO_FILE_URL = "https://zenodo.org/api/records/{record_id}/files/{filename}/content"

RESOLUTION_TAG_RE = re.compile(r"-(05mm|1mm|2mm)(?=-|\.json$)")

# Extent of the BrainWeb grid in mm (362x434x362 voxels at 0.5mm native
# resolution), duplicated from generate.py so this script has no import-time
# dependency on it (it lives in the same directory only by convention).
EXTENT_X = 181.0
EXTENT_Y = 217.0
EXTENT_Z = 181.0


def grid(extent: float, r: float) -> tuple[int, float]:
    """Voxel count and centered origin (mm) for a given extent/voxel size - same
    convention as generate.py's grid(), duplicated here (see note above) so the
    1mm affine can be computed directly from the phantom's physical size rather
    than derived from whatever affine the source 0.5mm file happens to store."""
    n = math.ceil(extent / r)
    origin = -(n - 1) / 2 * r
    return n, origin


def native_1mm_grid() -> tuple[tuple[int, int, int], np.ndarray]:
    """Resolution and centered 4x4 affine for the native 1mm grid."""
    (nx, ox), (ny, oy), (nz, oz) = (grid(EXTENT_X, 1.0), grid(EXTENT_Y, 1.0), grid(EXTENT_Z, 1.0))
    affine = np.array(
        [
            [1.0, 0.0, 0.0, ox],
            [0.0, 1.0, 0.0, oy],
            [0.0, 0.0, 1.0, oz],
            [0.0, 0.0, 0.0, 1.0],
        ]
    )
    return (nx, ny, nz), affine


# ===========================================================================
# Zenodo download
# ===========================================================================


def zenodo_record_id(doi: str) -> str:
    m = re.search(r"zenodo\.(\d+)$", doi)
    if not m:
        raise ValueError(f"not a Zenodo DOI: {doi!r}")
    return m.group(1)


def list_record_files(record_id: str) -> list[dict]:
    r = requests.get(ZENODO_RECORD_URL.format(record_id=record_id), timeout=60)
    r.raise_for_status()
    return r.json()["files"]


def download_record(record_id: str, cache_dir: Path, only: set[str] | None = None) -> list[Path]:
    """Download every file in the Zenodo record into cache_dir (skips files
    already present with the expected size, so re-runs resume for free).
    With `only`, download just the files with those names."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    paths = []
    for f in list_record_files(record_id):
        if only is not None and f["key"] not in only:
            continue
        name = f["key"]
        size = f.get("size")
        dest = cache_dir / name
        if dest.exists() and (size is None or dest.stat().st_size == size):
            print(f"  cached    {name}")
        else:
            url = ZENODO_FILE_URL.format(record_id=record_id, filename=quote(name, safe=""))
            print(f"  download  {name} ...")
            with requests.get(url, stream=True, timeout=300) as resp:
                resp.raise_for_status()
                with open(dest, "wb") as fh:
                    for chunk in resp.iter_content(chunk_size=1 << 20):
                        fh.write(chunk)
        paths.append(dest)
    return paths


# ===========================================================================
# NIfTI downsampling
# ===========================================================================


def block_average_2x2x2(data: np.ndarray) -> np.ndarray:
    """Average non-overlapping 2x2x2 blocks along the first 3 axes of a 4D array."""
    nx, ny, nz, nt = data.shape
    if nx % 2 or ny % 2 or nz % 2:
        raise ValueError(
            f"native shape {data.shape[:3]} is not evenly divisible by 2 in every "
            "spatial dimension - cannot block-average 2x2x2"
        )
    data = data.astype(np.float64, copy=False)
    reshaped = data.reshape(nx // 2, 2, ny // 2, 2, nz // 2, 2, nt)
    return reshaped.mean(axis=(1, 3, 5))


def downsample_nifti(
    src: Path, dst: Path, target_resolution: tuple[int, int, int], target_affine: np.ndarray
) -> None:
    """Block-average one 0.5mm NIfTI by factor 2 and write it as float32,
    keeping the same filename (it now *is* the collection's native data).

    The output affine is the centered grid computed by native_1mm_grid() -
    the source file's own affine is not read or trusted, only its voxel data
    and shape.
    """
    img = nibabel.load(src)
    assert isinstance(img, nibabel.Nifti1Image), f"{src} is not a NIfTI-1 file"
    data = np.asarray(img.dataobj)
    assert data.ndim == 4, f"{src}: expected 4D data, got shape {data.shape}"

    averaged = block_average_2x2x2(data)
    if averaged.shape[:3] != tuple(target_resolution):
        raise ValueError(
            f"{src}: downsampled shape {averaged.shape[:3]} != expected "
            f"{tuple(target_resolution)} - is this really the native 0.5mm file?"
        )
    averaged = averaged.astype(np.float32)

    out_img = nibabel.Nifti1Image(averaged, target_affine)
    out_img.set_sform(target_affine, code=2)  # 2 == ALIGNED (subject space), see NIFTI.md
    out_img.set_qform(None, code=0)
    nibabel.save(out_img, dst)


# ===========================================================================
# configs.tar rewriting
# ===========================================================================


def resolution_tag(name: str) -> str:
    """'05mm' / '1mm' / '2mm' encoded in a phantom filename, e.g. subj04-3T-1mm-cor.json."""
    m = RESOLUTION_TAG_RE.search(name)
    if not m:
        raise ValueError(f"can't determine resolution tag from filename {name!r}")
    return m.group(1)


ORIENTATION_RE = re.compile(r"-(tra|cor|sag)\.json$")


def is_2d_variant(name: str) -> bool:
    """True for the single-slice variants, e.g. subj04-3T-1mm-tra.json."""
    return ORIENTATION_RE.search(name) is not None


def _affine_4x4(reslice: dict) -> np.ndarray:
    return np.vstack([np.asarray(reslice["affine"], dtype=float), [0.0, 0.0, 0.0, 1.0]])


def is_native_1mm_grid(reslice: dict) -> bool:
    """True if a `reslice_to` describes exactly the native 1mm grid (same
    resolution and affine as native_1mm_grid()), i.e. resampling onto it is a
    no-op once the data is 1mm."""
    resolution, affine = native_1mm_grid()
    return tuple(reslice["resolution"]) == tuple(resolution) and np.allclose(
        _affine_4x4(reslice), affine
    )


def is_single_slice(reslice: dict | None) -> bool:
    """True if a `reslice_to` has exactly one axis of size 1 (one 2D slice)."""
    return reslice is not None and list(reslice["resolution"]).count(1) == 1


def in_plane_aligned_with_native_1mm(reslice: dict) -> bool:
    """True if every in-plane voxel centre of a single-slice `reslice_to` sits
    on a voxel centre of the native 1mm grid, with the same 1mm spacing. The
    slice axis (thickness, position) is not constrained here: its position is
    checked separately against the source config."""
    _, native = native_1mm_grid()
    m = np.linalg.inv(native) @ _affine_4x4(reslice)  # reslice voxel -> native voxel
    slice_axis = list(reslice["resolution"]).index(1)
    for axis in range(3):
        if axis == slice_axis:
            continue
        col = m[:3, axis]
        if not (np.allclose(col, np.round(col)) and np.isclose(np.abs(col).sum(), 1.0)):
            return False
    origin = m[:3, 3]
    return bool(np.allclose(origin, np.round(origin)))


def rewrite_config(name: str, cfg: dict) -> dict:
    """Rewrite one non-0.5mm config for the 1mm collection.

    Only the 3D 1mm configs change: their `reslice_to` is the full native 1mm
    grid, which the downsampled data now *is*, so it is removed. Everything
    else is kept as-is:

    - the 2D 1mm variants (`-tra/-cor/-sag`) keep their single-slice
      `reslice_to`: it selects the slice. Its in-plane grid coincides with the
      native 1mm voxels and the 8mm slab is centred on the native voxel at
      world 0 (see check_rewritten_configs), so the source's grid stays valid;
    - the 2mm configs (3D and 2D) still resample, now from the 1mm data,
      since the NIfTI files they reference were overwritten in place.

    Any other 1mm `reslice_to` (neither the full native grid nor one slice) is
    unexpected and raises instead of being silently dropped or kept.
    """
    if resolution_tag(name) != "1mm" or "reslice_to" not in cfg:
        return cfg
    reslice = cfg["reslice_to"]
    if is_native_1mm_grid(reslice):
        cfg = dict(cfg)
        del cfg["reslice_to"]
        return cfg
    if is_single_slice(reslice):
        return cfg
    raise ValueError(
        f"{name}: unexpected 1mm reslice_to {reslice!r} - neither the full native "
        "1mm grid nor a single slice"
    )


def rewrite_configs_tar(src_tar: Path, dst_tar: Path) -> list[str]:
    """Drop native-0.5mm configs, strip `reslice_to` from the 3D 1mm configs
    (now native), keep the single-slice `reslice_to` of the 2D 1mm variants
    and leave the 2mm configs untouched - see rewrite_config(). The result is
    checked with check_rewritten_configs() before the tar is written.
    """
    kept: dict[str, bytes] = {}
    with tarfile.open(src_tar, "r") as tin:
        for member in tin.getmembers():
            if not member.isfile():
                continue
            tag = resolution_tag(member.name)
            if tag == "05mm":
                continue
            raw = tin.extractfile(member).read()
            if tag == "1mm":
                cfg = rewrite_config(member.name, json.loads(raw))
                raw = json.dumps(cfg, indent=2).encode("utf-8")
            kept[member.name] = raw

    check_rewritten_configs({name: json.loads(raw) for name, raw in kept.items()})

    with tarfile.open(dst_tar, "w") as tout:
        for name in sorted(kept):
            data = kept[name]
            info = tarfile.TarInfo(name=name)
            info.size = len(data)
            tout.addfile(info, io.BytesIO(data))

    return sorted(kept)


def check_rewritten_configs(configs: dict[str, dict]) -> None:
    """Sanity-check a rewritten configs.tar (name -> parsed config):

    - no native-0.5mm config is left;
    - every 2D variant (`-tra/-cor/-sag`) has a `reslice_to` with exactly one
      slice;
    - every 3D 1mm config has no `reslice_to` (1mm is native);
    - every 2D 1mm variant's in-plane grid lies on the native 1mm voxels.

    Raises ValueError listing every violation.
    """
    errors = []
    for name in sorted(configs):
        cfg = configs[name]
        tag = resolution_tag(name)
        reslice = cfg.get("reslice_to")
        if tag == "05mm":
            errors.append(f"{name}: native-0.5mm config must be dropped")
        elif is_2d_variant(name):
            if not is_single_slice(reslice):
                errors.append(f"{name}: 2D variant needs a single-slice reslice_to, got {reslice!r}")
            elif tag == "1mm" and not in_plane_aligned_with_native_1mm(reslice):
                errors.append(f"{name}: in-plane grid is not aligned with the native 1mm grid")
        elif tag == "1mm" and reslice is not None:
            errors.append(f"{name}: 3D 1mm config must not have a reslice_to (1mm is native)")
    if errors:
        raise ValueError("rewritten configs failed the check:\n  " + "\n  ".join(errors))


# ===========================================================================
# registry.json entry
# ===========================================================================

PLACEHOLDER_DOI = "10.5281/zenodo.00000000"


def _flatten(entries: list) -> list[str]:
    names = []
    for e in entries:
        if isinstance(e, str):
            names.append(e)
        else:
            names.extend(_flatten(e.get("phantoms", [])))
    return names


def _filter_out_native_05mm(entries: list) -> list:
    """Recursively drop every '-05mm' filename/group from a phantoms[] list."""
    out = []
    for e in entries:
        if isinstance(e, str):
            if resolution_tag(e) != "05mm":
                out.append(e)
            continue
        filtered_children = _filter_out_native_05mm(e.get("phantoms", []))
        if not filtered_children:
            continue
        new_group = dict(e)
        new_group["phantoms"] = filtered_children
        names = _flatten(filtered_children)
        if new_group.get("default") not in names:
            new_group["default"] = names[0]
        out.append(new_group)
    return out


SOURCE_COLLECTION = "endres-brainweb_highres-001"


def derive_registry_entry(
    registry: dict, source: str = SOURCE_COLLECTION, doi: str = PLACEHOLDER_DOI
) -> dict:
    """Build the 1mm collection's entry (endres-brainweb-001) from the
    already-published 0.5mm entry: same phantom filenames/groups, minus every
    native-0.5mm one."""
    src = registry[source]
    return {
        "description": (
            "1mm and 2mm variants of the 20 anatomical brain models from the BrainWeb "
            "Simulated Brain Database (McGill BIC; Aubert-Broche et al., IEEE TMI 2006) "
            "at 3T and 7T, downsampled from collection-brainweb's native 0.5mm data by "
            "averaging 2x2x2 voxel blocks (1mm is native resolution; 2mm is resampled "
            "from it on load). Same nested layout as collection-brainweb (subject > "
            "field strength/resolution), without the large native 0.5mm data."
        ),
        "keywords": [*src.get("keywords", []), "downsampled"],
        "authors": src["authors"],
        "license": src["license"],
        "doi": doi,
        "phantoms": _filter_out_native_05mm(src["phantoms"]),
    }


# ===========================================================================
# CLI
# ===========================================================================


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("target_dir", type=Path, nargs="?", help="where to write the endres-brainweb-001 payload")
    parser.add_argument(
        "--download-cache", type=Path, default=None,
        help="directory to cache the downloaded source record in "
             "(default: <target_dir>/.download-cache)",
    )
    parser.add_argument(
        "--collection", default=SOURCE_COLLECTION,
        help=f"registry.json collection to downsample from (default: {SOURCE_COLLECTION})",
    )
    parser.add_argument(
        "--configs-only", action="store_true",
        help="download only the source configs.tar and write only the rewritten configs.tar",
    )
    parser.add_argument(
        "--check-configs", type=Path, metavar="CONFIGS_TAR",
        help="check an existing (rewritten) configs.tar with check_rewritten_configs() and exit",
    )
    parser.add_argument(
        "--print-registry-entry", action="store_true",
        help="print the endres-brainweb-001 registry.json entry (no download) and exit",
    )
    args = parser.parse_args()

    if args.check_configs is not None:
        with tarfile.open(args.check_configs, "r") as tar:
            configs = {
                m.name: json.loads(tar.extractfile(m).read()) for m in tar.getmembers() if m.isfile()
            }
        check_rewritten_configs(configs)
        print(f"{args.check_configs}: {len(configs)} configs OK")
        return

    registry = json.loads(REGISTRY_JSON.read_text(encoding="utf-8"))

    if args.print_registry_entry:
        print(json.dumps(derive_registry_entry(registry, args.collection), indent=2))
        return

    if args.target_dir is None:
        parser.error("target_dir is required unless --print-registry-entry or --check-configs is given")

    doi = registry[args.collection]["doi"]
    record_id = zenodo_record_id(doi)
    cache_dir = args.download_cache or (args.target_dir / ".download-cache")

    print(f"Downloading {args.collection} ({doi}) into {cache_dir} ...")
    downloaded = download_record(record_id, cache_dir, {"configs.tar"} if args.configs_only else None)

    args.target_dir.mkdir(parents=True, exist_ok=True)

    if not args.configs_only:
        target_resolution, target_affine = native_1mm_grid()
        nifti_files = [p for p in downloaded if p.name != "configs.tar"]
        print(f"\nDownsampling {len(nifti_files)} NIfTI file(s) by factor 2 ...")
        for src in sorted(nifti_files):
            downsample_nifti(src, args.target_dir / src.name, target_resolution, target_affine)
            print(f"  downsampled {src.name}")

    print("\nRewriting configs.tar ...")
    kept = rewrite_configs_tar(cache_dir / "configs.tar", args.target_dir / "configs.tar")
    print(
        f"  kept {len(kept)} configs (dropped native-0.5mm, stripped reslice_to from 3D 1mm, "
        "kept the single-slice reslice_to of 2D 1mm) - check passed"
    )

    print(f"\nDone. Upload every file in {args.target_dir} (except .download-cache/) "
          "to the Zenodo record of endres-brainweb-001.")


if __name__ == "__main__":
    main()
