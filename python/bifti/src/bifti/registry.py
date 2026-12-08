# Fetch the public phantom catalog/registry and download phantoms from Zenodo. A
# readable reference for working off catalog.json + registry.json (see
# ../REGISTRY.md): list what's discoverable (the catalog), resolve each label to
# an immutable registry name, then pull a phantom's JSON plus every NIfTI it
# references into a local cache. Demo code - it assumes both files are well-formed
# (CI validates them). Deps: requests. See phantom.py for the data model the JSON
# parses to.

from __future__ import annotations

import io
import json
import os
import re
import tarfile
import tempfile
from pathlib import Path
from urllib.parse import quote

import requests

from .phantom import BiftiPhantom, NiftiRef, NiftiMapping

HERE = Path(__file__).parent
CACHE = HERE / "cache"
REGISTRY_URL = (
    "https://raw.githubusercontent.com/mrx-org/bifti-phantoms/"
    "refs/heads/main/registry.json"
)
CATALOG_URL = (
    "https://raw.githubusercontent.com/mrx-org/bifti-phantoms/"
    "refs/heads/main/catalog.json"
)
# A Zenodo version DOI ("10.5281/zenodo.<id>") embeds the record id; that's all
# we need to pull a file straight from the API.
ZENODO_FILE_URL = "https://zenodo.org/api/records/{record_id}/files/{filename}/content"


# ===========================================================================
# Public entry points
# ===========================================================================


def load_catalog() -> dict[str, str]:
    """Download the latest catalog.json from GitHub and return it parsed.

    Maps a human-readable label to an immutable registry collection name. This
    is the discovery list: what a tool shows when asked to "list phantoms".
    Resolve each value against ``load_registry()`` to get the collection entry.
    """
    return json.loads(_http_get(CATALOG_URL))


def load_registry():
    """Download the latest registry.json from GitHub and return it parsed.

    The immutable archive of every published collection, keyed by its permanent
    ``<author>-<name>-<number>`` name. Use ``load_catalog()`` for the curated,
    discoverable subset.
    """
    return json.loads(_http_get(REGISTRY_URL))


def load_registry_phantom(collection: str, name: str) -> Path:
    """Download a phantom's JSON and every NIfTI it references into the cache.

    ``collection`` is an immutable registry name (a value from ``load_catalog()``,
    or a key of ``load_registry()``), not a catalog label. Returns the path to
    the .json of the downloaded phantom. Re-running this function does nothing as
    phantoms are immutable and cached.

    Safe to call concurrently for the same phantom, from several threads or
    processes: every file is written to a temporary file next to it and renamed
    into place once complete, so a cached file is never seen half-written and an
    interrupted download leaves no truncated file behind.
    """
    doi = load_registry()[collection]["doi"]

    dir_ = CACHE / f"{collection}-{doi.replace('/', '_')}"
    dir_.mkdir(parents=True, exist_ok=True)

    record_id = _zenodo_record_id(doi)
    json_path = _download_json(dir_, record_id, name)
    phantom = BiftiPhantom.load(json_path)
    for filename in collect_nifti_files(phantom):
        _download_to(dir_, doi, filename)
    return json_path


def flatten_phantoms(phantoms: list) -> list[str]:
    """Every phantom filename in a (possibly nested) phantoms list, depth-first.

    A ``phantoms`` entry is either a filename string or a group object
    (``{"group": ..., "phantoms": [...]}``); this walks past groups to
    collect every filename regardless of nesting depth.
    """
    files: list[str] = []
    for entry in phantoms:
        if isinstance(entry, str):
            files.append(entry)
        else:
            files.extend(flatten_phantoms(entry.get("phantoms", [])))
    return files


# ===========================================================================
# Internals
# ===========================================================================


def _zenodo_record_id(doi: str) -> str:
    """Extract the record id from a Zenodo version DOI ("10.5281/zenodo.<id>")."""
    m = re.search(r"zenodo\.(\d+)$", doi)
    if not m:
        raise ValueError(f"Not a Zenodo DOI: {doi!r}")
    return m.group(1)


def _http_get(url: str) -> bytes:
    """GET a URL and return its bytes (raises on any non-2xx status)."""
    r = requests.get(url, timeout=60)
    r.raise_for_status()
    return r.content


def _write_atomic(dest: Path, data: bytes) -> None:
    """Write ``data`` to ``dest`` atomically.

    The bytes go to a uniquely named temporary file in the same directory (so the
    rename stays on one filesystem), are flushed to disk and then renamed over
    ``dest``. Readers see either no file or the complete one; a crash leaves at
    most a stray ``.tmp`` file. Concurrent writers each use their own temporary
    file and write the same bytes (the DOI is immutable), so the last rename
    winning is harmless.
    """
    fd, tmp = tempfile.mkstemp(dir=dest.parent, prefix=f".{dest.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, dest)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _download_to(dir_: Path, doi: str, filename: str) -> Path:
    """Download ``filename`` from the Zenodo record ``doi`` into ``dir_``.

    A no-op if the file is already cached (the DOI guarantees identical bytes).
    """
    dest = dir_ / filename
    if not dest.exists():
        record_id = _zenodo_record_id(doi)
        url = ZENODO_FILE_URL.format(record_id=record_id, filename=filename)
        _write_atomic(dest, _http_get(url))
    return dest


def _download_json(dir_: Path, record_id: str, name: str) -> Path:
    """Resolve a phantom JSON following the spec lookup order (REGISTRY.md).

    1. Try fetching ``name`` directly from the Zenodo record.
    2. Fall back to downloading ``configs.tar`` and extracting ``name`` from it.

    ``configs.tar`` is cached to ``dir_/configs.tar`` so multiple calls for
    phantoms in the same collection only download the archive once.
    """
    dest = dir_ / name
    if dest.exists():
        return dest

    # 1. Direct
    try:
        url = ZENODO_FILE_URL.format(record_id=record_id, filename=quote(name, safe=""))
        _write_atomic(dest, _http_get(url))
        return dest
    except Exception:
        pass

    # 2. configs.tar
    archive = dir_ / "configs.tar"
    if not archive.exists():
        url = ZENODO_FILE_URL.format(record_id=record_id, filename="configs.tar")
        _write_atomic(archive, _http_get(url))

    with tarfile.open(fileobj=io.BytesIO(archive.read_bytes()), mode="r:") as tf:
        member = tf.getmember(name)  # raises KeyError if absent
        extracted = tf.extractfile(member)
        if extracted is None:
            raise ValueError(f"{name!r} is not a regular file in configs.tar")
        _write_atomic(dest, extracted.read())
    return dest


def _ref_file(prop) -> str | None:
    """The NIfTI filename a tissue property references, or None for a scalar."""
    if isinstance(prop, NiftiRef):
        return prop.file_name.name
    if isinstance(prop, NiftiMapping):
        return prop.file.file_name.name
    return None  # a plain number references no file


def collect_nifti_files(phantom: BiftiPhantom) -> list[str]:
    """Every distinct NIfTI filename referenced across all of a phantom's tissues."""
    files: list[str] = []
    seen: set[str] = set()

    def add(filename: str | None) -> None:
        if filename and filename not in seen:
            seen.add(filename)
            files.append(filename)

    for tissue in phantom.tissues.values():
        add(tissue.density.file_name.name)
        for prop in (tissue.T1, tissue.T2, tissue.T2dash, tissue.ADC, tissue.dB0):
            add(_ref_file(prop))
        for channel in (*tissue.B1_tx, *tissue.B1_rx):
            add(_ref_file(channel))
    return files


# ===========================================================================
# Example usage
# ===========================================================================

if __name__ == "__main__":
    registry = load_registry()
    for label, collection_name in load_catalog().items():
        entry = registry.get(collection_name)
        if entry is None:
            print(f"{label}  ->  {collection_name}  (MISSING from registry)")
            continue
        print(f"{label}  ->  {collection_name}  ({entry['doi']})")
        for phantom in flatten_phantoms(entry["phantoms"]):
            print(f"    {phantom}")
