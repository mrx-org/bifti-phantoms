"""Concurrent registry downloads: no thread may see a partly written cache file."""

from __future__ import annotations

import io
import json
import tarfile
import threading
import time
from pathlib import Path
from urllib.parse import unquote

import pytest
import requests

from bifti import NumpyPhantom
from bifti import registry as reg

DATA = Path(__file__).resolve().parent.parent / "examples" / "data"
RECORD_ID = "4242"
COLLECTION = "test-race-001"
NAME = "race.json"


def _record_files() -> dict[str, bytes]:
    """A fake Zenodo record: the NIfTIs of the shapes example, and the phantom JSON
    only inside configs.tar (as in endres-brainweb-001), so both lookup paths run.
    The JSON is padded so writing it takes a while."""
    files = {p.name: p.read_bytes() for p in DATA.glob("shapes_*.nii.gz")}
    phantom = (DATA / "shapes.json").read_text() + " " * (4 << 20)
    payload = phantom.encode()
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        info = tarfile.TarInfo(NAME)
        info.size = len(payload)
        tar.addfile(info, io.BytesIO(payload))
    files["configs.tar"] = buf.getvalue()
    return files


@pytest.fixture
def fake_zenodo(monkeypatch, tmp_path):
    files = _record_files()
    prefix = f"https://zenodo.org/api/records/{RECORD_ID}/files/"

    def http_get(url: str) -> bytes:
        time.sleep(0.01)  # let the threads overlap
        name = unquote(url.removeprefix(prefix).removesuffix("/content"))
        if name not in files:
            raise requests.HTTPError(f"404 for {url}")
        return files[name]

    registry = {COLLECTION: {"doi": f"10.5281/zenodo.{RECORD_ID}", "phantoms": [NAME]}}
    monkeypatch.setattr(reg, "_http_get", http_get)
    monkeypatch.setattr(reg, "load_registry", lambda: registry)
    monkeypatch.setattr(reg, "CACHE", tmp_path)
    return tmp_path


@pytest.mark.parametrize("round_", range(5))
def test_concurrent_downloads_never_see_partial_files(fake_zenodo, round_):
    threads = 8
    barrier = threading.Barrier(threads)
    results: list[object] = [None] * threads

    def worker(i: int) -> None:
        barrier.wait()
        try:
            path = reg.load_registry_phantom(COLLECTION, NAME)
            results[i] = NumpyPhantom.load(path).tissues["disk"].density.shape
        except Exception as exc:  # noqa: BLE001 - reported below
            results[i] = exc

    pool = [threading.Thread(target=worker, args=(i,)) for i in range(threads)]
    for t in pool:
        t.start()
    for t in pool:
        t.join()

    assert results == [(40, 32, 4)] * threads
    cached = sorted(p.name for p in next(fake_zenodo.iterdir()).iterdir())
    assert cached == sorted(["configs.tar", NAME, *(p.name for p in DATA.glob("shapes_*.nii.gz"))])


def test_write_atomic_replaces_and_cleans_up(tmp_path):
    dest = tmp_path / "file.json"
    reg._write_atomic(dest, b"first")
    reg._write_atomic(dest, b"second")
    assert dest.read_bytes() == b"second"
    assert [p.name for p in tmp_path.iterdir()] == ["file.json"]


def test_write_atomic_leaves_no_file_on_error(tmp_path):
    with pytest.raises(TypeError):
        reg._write_atomic(tmp_path / "file.json", "not bytes")  # type: ignore[arg-type]
    assert list(tmp_path.iterdir()) == []
