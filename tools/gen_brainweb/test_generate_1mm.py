"""Tests for generate_1mm.py's configs.tar rewriting (no network, no NIfTIs).

Run from the repository root:
    uv run --with numpy --with nibabel --with requests --with pytest \
        pytest tools/gen_brainweb/test_generate_1mm.py
"""

from __future__ import annotations

import io
import json
import sys
import tarfile
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import generate  # noqa: E402  (the 0.5mm source generator: same reslice_to grids)
import generate_1mm as g  # noqa: E402

ORIENTATIONS = [("tra", generate.reslice_tra), ("cor", generate.reslice_cor), ("sag", generate.reslice_sag)]


def source_configs() -> dict[str, dict]:
    """The configs of one subject/field as generate.py builds them for the 0.5mm collection."""
    configs = {}
    for res_str, r in generate.RESOLUTIONS:
        prefix = f"subj04-3T-{res_str}"
        base = {"system": {"gyro": 42.5764, "B0": 3}, "tissues": {"gm": {"density": "subj04.nii.gz[0]"}}}
        configs[f"{prefix}.json"] = base if r == 0.5 else {"reslice_to": generate.reslice_3d(r), **base}
        for orient, fn in ORIENTATIONS:
            configs[f"{prefix}-{orient}.json"] = {"reslice_to": fn(r), **base}
    return configs


def write_tar(path: Path, configs: dict[str, dict]) -> None:
    with tarfile.open(path, "w") as tar:
        for name, cfg in configs.items():
            data = json.dumps(cfg).encode()
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))


def read_tar(path: Path) -> dict[str, dict]:
    with tarfile.open(path, "r") as tar:
        return {m.name: json.loads(tar.extractfile(m).read()) for m in tar.getmembers()}


@pytest.fixture
def rewritten(tmp_path: Path) -> tuple[dict[str, dict], dict[str, dict]]:
    src = source_configs()
    write_tar(tmp_path / "src.tar", src)
    g.rewrite_configs_tar(tmp_path / "src.tar", tmp_path / "dst.tar")
    return src, read_tar(tmp_path / "dst.tar")


def test_drops_05mm(rewritten):
    _, out = rewritten
    assert sorted(out) == sorted(n for n in source_configs() if "-05mm" not in n)


def test_2d_variants_keep_single_slice_reslice(rewritten):
    src, out = rewritten
    for name, cfg in out.items():
        if g.is_2d_variant(name):
            assert cfg["reslice_to"] == src[name]["reslice_to"], name
            assert cfg["reslice_to"]["resolution"].count(1) == 1, name


def test_1mm_3d_has_no_reslice_and_2mm_untouched(rewritten):
    src, out = rewritten
    assert "reslice_to" not in out["subj04-3T-1mm.json"]
    assert out["subj04-3T-2mm.json"] == src["subj04-3T-2mm.json"]
    assert out["subj04-3T-1mm-tra.json"]["reslice_to"]["resolution"] == [181, 217, 1]


def test_1mm_2d_grids_lie_on_native_1mm_grid():
    for _, fn in ORIENTATIONS:
        assert g.in_plane_aligned_with_native_1mm(fn(1.0))
    # Shifted by half a voxel: no longer on the native voxel centres.
    shifted = generate.reslice_tra(1.0)
    shifted["affine"][0][3] += 0.5
    assert not g.in_plane_aligned_with_native_1mm(shifted)


def test_3d_1mm_reslice_is_the_native_grid():
    assert g.is_native_1mm_grid(generate.reslice_3d(1.0))
    assert not g.is_native_1mm_grid(generate.reslice_3d(2.0))


def test_check_rejects_the_old_behaviour():
    """The published 1.0 configs.tar: every 1mm config lost its reslice_to."""
    configs = {n: dict(c) for n, c in source_configs().items() if "-05mm" not in n}
    for name, cfg in configs.items():
        if "-1mm" in name:
            cfg.pop("reslice_to", None)
    with pytest.raises(ValueError, match="subj04-3T-1mm-tra.json: 2D variant needs a single-slice"):
        g.check_rewritten_configs(configs)


def test_check_rejects_3d_1mm_with_reslice():
    configs = {"subj04-3T-1mm.json": {"reslice_to": generate.reslice_3d(1.0)}}
    with pytest.raises(ValueError, match="must not have a reslice_to"):
        g.check_rewritten_configs(configs)


def test_unexpected_1mm_reslice_raises():
    odd = {"reslice_to": {"affine": [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]], "resolution": [10, 10, 10]}}
    with pytest.raises(ValueError, match="unexpected 1mm reslice_to"):
        g.rewrite_config("subj04-3T-1mm.json", odd)
