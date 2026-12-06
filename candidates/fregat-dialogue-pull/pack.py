"""Deterministic Core-only ZIP from explicit, hashed allowlists; no staging tree."""

import hashlib
from pathlib import Path
from zipfile import ZIP_STORED, ZipFile, ZipInfo

root = Path(__file__).resolve().parent
base = root.parent / "fregat-dialogue/baseline"
overlay = {"__init__.py", "manifest.json", "dialogue_http.py", "dialogue_pull.py", "dialogue-pull-v1.js"}


def manifest(path):
    return {name.removeprefix("./"): digest for digest, name in
            (line.split("  ", 1) for line in path.read_text().splitlines())}


def checked(directory, name, digest):
    path = directory / name
    if path.resolve() != directory.resolve() / name or not path.is_file():
        raise SystemExit(f"Invalid source path: {name}")
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != digest:
        raise SystemExit(f"Hash mismatch: {name}")
    return raw


baseline = manifest(base / "ha.sha256")
files = {name: checked(base / "ha", name, digest) for name, digest in baseline.items()}
hashes = manifest(root / "HA.sha256")
if set(hashes) != set(baseline) | overlay:
    raise SystemExit("Unexpected file list")
for name in overlay:
    files[name] = checked(root / "ha", name, hashes[name])
if any(hashlib.sha256(raw).hexdigest() != hashes[name] for name, raw in files.items()):
    raise SystemExit("Final component hash mismatch")

output = root / "out" / "station_llm-dialogue-0.5.0.zip"
output.parent.mkdir(exist_ok=True)
with ZipFile(output, "w", compression=ZIP_STORED) as archive:
    for name, raw in sorted(files.items()):
        item = ZipInfo(f"station_llm/{name}", (2026, 12, 3, 0, 0, 0))
        item.external_attr = 0o100644 << 16
        archive.writestr(item, raw)
