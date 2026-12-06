"""Build the complete station_llm folder, without caches or extra files."""

from hashlib import sha256
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo
import json

ROOT = Path(__file__).resolve().parent
VERSION = "0.3.3"
CHANGED = {
    "README.md", "__init__.py", "bridge.py", "button.py", "coordinator.py", "entity.py", "manifest.json", "model.py",
    "number.py", "select.py", "sensor.py", "strings.json", "translations/en.json", "translations/ru.json",
}


def build():
    base = dict(line.split(maxsplit=1)[::-1] for line in (ROOT / "BASELINE.sha256").read_text().splitlines())
    assert json.loads((ROOT / "station_llm/manifest.json").read_text())["version"] == VERSION
    out = ROOT / "out"
    out.mkdir(exist_ok=True)
    payloads = {name: (ROOT / name).read_bytes() for name in sorted(base)}
    checksums = {name: sha256(data).hexdigest() for name, data in payloads.items()}
    assert {name.removeprefix("station_llm/") for name, digest in checksums.items() if digest != base[name]} == CHANGED
    archive = out / f"station_llm-{VERSION}.zip"
    with ZipFile(archive, "w") as zf:
        for name, data in payloads.items():
            member = ZipInfo(name, (2026, 12, 4, 0, 0, 0))
            member.create_system = 3
            member.external_attr = 0o100644 << 16
            zf.writestr(member, data, compress_type=ZIP_DEFLATED, compresslevel=9)
    (out / "ARCHIVE.sha256").write_text(f"{sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n")
    (out / "FILES.sha256").write_text("".join(f"{digest}  {name}\n" for name, digest in checksums.items()))


if __name__ == "__main__":
    build()
