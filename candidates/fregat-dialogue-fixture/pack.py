"""Deterministic, explicit allowlist. Secrets, test helpers and caches cannot enter."""

from hashlib import sha256
import os
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent
APP = "app/fregat_dialogue_fixture"
CORE = "core/custom_components/fregat_dialogue_fixture"
FILES = [
    "INSTALL.md", "tools/check_backup.py",
    *(f"{APP}/{name}" for name in (".dockerignore", "Dockerfile", "config.yaml", "main.go")),
    *(f"{CORE}/{name}" for name in ("manifest.json", "__init__.py", "transport.py", "card-v1.js")),
]


def build():
    os.umask(0o077)
    out = ROOT / "out"
    out.mkdir(mode=0o700, exist_ok=True)
    out.chmod(0o700)
    archive = out / "fregat-dialogue-fixture-0.1.0.zip"
    contents = {}
    for name in sorted(FILES):
        path = ROOT / name
        if path.resolve(strict=True) != path or not path.is_file():
            raise ValueError(f"not a regular input: {name}")
        payload = path.read_bytes()
        if b"-----BEGIN PRIVATE KEY-----" in payload or b"192.168.88.207" in payload:
            raise ValueError(f"forbidden input: {name}")
        contents[name] = payload
    contents["SHA256SUMS"] = "".join(f"{sha256(b).hexdigest()}  {name}\n" for name, b in contents.items()).encode()
    with ZipFile(archive, "w") as z:
        for name, payload in contents.items():
            entry = ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = 0o100600 << 16
            z.writestr(entry, payload, compress_type=ZIP_DEFLATED, compresslevel=9)
    (out / "ARCHIVE.sha256").write_text(f"{sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n", encoding="ascii")
    for path in (archive, out / "ARCHIVE.sha256"):
        path.chmod(0o600)


if __name__ == "__main__":
    build()
