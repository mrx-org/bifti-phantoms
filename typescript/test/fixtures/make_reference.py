"""Reference values from the Python reader, which the TypeScript tests compare against.

Loads the example phantoms in python/bifti/examples/data with ``bifti.NumpyPhantom`` and
writes per-map statistics and sample voxels to ``reference.json``, and what the Python
writer produces to ``reference_write.json``. Re-run after changing
the example data or the Python loader (NumPy backend, not torch)::

    cd python/bifti
    BIFTI_RESAMPLE_BACKEND=numpy uv run python ../../typescript/test/fixtures/make_reference.py
"""

from __future__ import annotations

import gzip
import json
import math
import tempfile
import warnings
from pathlib import Path

import numpy as np

from bifti import BiftiPhantom, NumpyPhantom
from bifti._nifti_write import build_header
from bifti.phantom import NiftiMapping, NiftiRef, ResliceTo

HERE = Path(__file__).resolve().parent
DATA = HERE.parent.parent.parent / "python" / "bifti" / "examples" / "data"


def samples(shape) -> list[list[int]]:
    """A few fixed voxels spread through the volume."""
    pts = []
    for k in range(7):
        pts.append([(k * 3 + 1) * n // 23 % n for n in shape])
        pts.append([(n - 1) * k // 6 for n in shape])
    return pts


def stats(volume: np.ndarray) -> dict:
    out = {
        "sum": float(np.real(volume).sum()),
        "sumsq": float((np.abs(volume) ** 2).sum()),
        "samples": [[*p, float(np.real(volume[tuple(p)]))] for p in samples(volume.shape)],
    }
    if np.iscomplexobj(volume):
        out["imag_sum"] = float(np.imag(volume).sum())
    return out


def prop(config, volume: np.ndarray) -> dict:
    if isinstance(config, (NiftiRef, NiftiMapping)):
        return stats(volume)
    value = float(config)
    return {"constant": "inf" if math.isinf(value) else value}


def reference(config: BiftiPhantom, **kw) -> dict:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        phantom = NumpyPhantom.load_from_config(config, DATA, **kw)
    tissues = {}
    for name, t in phantom.tissues.items():
        c = config.tissues[name]
        tissues[name] = {
            "shape": list(t.shape),
            "affine": [list(map(float, row)) for row in t.affine],
            "density": stats(t.density),
            "T1": prop(c.T1, t.T1),
            "T2": prop(c.T2, t.T2),
            "T2dash": prop(c.T2dash, t.T2dash),
            "ADC": prop(c.ADC, t.ADC),
            "dB0": prop(c.dB0, t.dB0),
            "B1tx": [prop(ch, t.B1_tx[i]) for i, ch in enumerate(c.B1_tx)],
            "B1rx": [prop(ch, t.B1_rx[i]) for i, ch in enumerate(c.B1_rx)],
        }
    return tissues


def main() -> None:
    cases: dict[str, dict] = {}
    for name in ["shapes.json", "shapes_resliced.json", "shapes_downsampled.json", "subj42-3T.json"]:
        cases[name] = {"json": name, "tissues": reference(BiftiPhantom.load(DATA / name))}

    # Oblique (37 degrees about z): the quadrature path, with the default and a raised cap.
    c, s = 0.8, 0.6
    oblique = {
        "affine": [[30 * c, -30 * s, 0, -30], [30 * s, 30 * c, 0, -30], [0, 0, 5, -10]],
        "resolution": [3, 3, 4],
    }
    for max_substeps in (8, 10):
        config = BiftiPhantom.load(DATA / "shapes.json")
        config.reslice_to = ResliceTo(**oblique)
        cases[f"oblique-{max_substeps}"] = {
            "json": "shapes.json",
            "reslice_to": oblique,
            "max_substeps": max_substeps,
            "tissues": reference(config, max_substeps=max_substeps),
        }

    # A transposed / flipped axis-aligned target: the separable path with a permutation.
    permuted = {
        "affine": [[0, 4, 0, -50], [-3.5, 0, 0, 40], [0, 0, 6, -9]],
        "resolution": [20, 25, 3],
        "move_to": "center",
    }
    config = BiftiPhantom.load(DATA / "shapes.json")
    config.reslice_to = ResliceTo.from_dict(permuted)
    cases["permuted"] = {"json": "shapes.json", "reslice_to": permuted, "tissues": reference(config)}

    # NIfTI-1 headers of the writer, which every implementation must reproduce byte for byte.
    headers = []
    for shape, volumes, affine, dtype in [
        ([40, 32, 4], 3, [[3, 0, 0, -60], [0, 3, 0, -48], [0, 0, 5, -10]], "<f8"),
        ([100, 100, 1], 1, [[2.2, 0, 0, -110], [0, 2.2, 0, -110], [0, 0, 8, 0]], "<f4"),
        ([3, 3, 4], 2, oblique["affine"], "<c16"),
        ([20, 25, 3], 1, [[0, 4, 0, -50], [-3.5, 0, 0, 40], [0, 0, 6, -9]], "<c8"),
    ]:
        header = build_header(shape, volumes, affine, np.dtype(dtype))
        headers.append({"shape": shape, "volumes": volumes, "affine": affine, "dtype": dtype, "hex": header.hex()})

    # What NumpyPhantom.save writes: the JSON and every NIfTI's header and shape.
    saved = []
    for name, threshold in [
        ("shapes.json", None),
        ("shapes.json", 0.0),
        ("shapes.json", 1e9),
        ("shapes_resliced.json", None),
        ("subj42-3T.json", None),
    ]:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            phantom = NumpyPhantom.load(DATA / name)
            with tempfile.TemporaryDirectory() as tmp:
                phantom.save(tmp, "out.json", constant_threshold=threshold)
                niftis = {}
                for path in sorted(Path(tmp).glob("*.nii.gz")):
                    blob = gzip.decompress(path.read_bytes())
                    niftis[path.name] = {"header": blob[:352].hex()}
                saved.append({
                    "json": name,
                    "constant_threshold": threshold,
                    "saved": json.loads((Path(tmp) / "out.json").read_text()),
                    "niftis": niftis,
                })

    out = HERE / "reference.json"
    out.write_text(json.dumps(cases, indent=1) + "\n", newline="\n")
    print(f"wrote {out}")
    out = HERE / "reference_write.json"
    out.write_text(json.dumps({"nifti_headers": headers, "saved": saved}, indent=1) + "\n", newline="\n")
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
