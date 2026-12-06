"""Deterministic, allowlisted zip, no walks across the staging tree."""

import hashlib
from pathlib import Path
from zipfile import ZIP_STORED, ZipFile, ZipInfo

root = Path(__file__).resolve().parent
component = root / "out/ha/station_llm"
allowed = {line.split("  ", 1)[1] for line in (root.parent / "fregat-dialogue/baseline/ha.sha256").read_text().splitlines()}
allowed.update(("dialogue_http.py", "dialogue_push.py", "dialogue-push-v1.js"))
data = []
for line in (root / "HA.sha256").read_text().splitlines():
    digest, name = line.split("  ", 1)
    name = name.removeprefix("./")
    path = component / name
    if name not in allowed or path.resolve() != component.resolve() / name or path.is_symlink():
        raise SystemExit("Unexpected component file")
    allowed.remove(name)
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != digest:
        raise SystemExit("Component hash mismatch")
    data.append((name, raw))
if allowed:
    raise SystemExit("Missing component file")
with ZipFile(root / "out/station_llm-dialogue-0.4.0.zip", "w", compression=ZIP_STORED) as archive:
    for name, raw in sorted(data):
        item = ZipInfo(f"station_llm/{name}", (2026, 12, 2, 0, 0, 0))
        item.external_attr = 0o100644 << 16
        archive.writestr(item, raw)
