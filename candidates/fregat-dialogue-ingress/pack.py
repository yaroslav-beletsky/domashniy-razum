from hashlib import sha256
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent
VERSION = "0.6.1"
FILES = ["RUNBOOK-0.6.1.md", *(f"app/fregat_dialogue/{p}" for p in
         ("Dockerfile", "config.yaml", "main.go", "provision.go", "panel.css", "panel.html", "panel.js"))]


def manifest(names_and_bytes):
    return "".join(f"{sha256(data).hexdigest()}  {name}\n" for name, data in names_and_bytes).encode("ascii")


def main():
    out = ROOT / "out"
    out.mkdir(exist_ok=True)
    archive = out / f"fregat-dialogue-ingress-{VERSION}.zip"
    members = [(name, (ROOT / name).read_bytes()) for name in FILES]
    with ZipFile(archive, "w") as z:
        for name, data in [*members, ("SHA256SUMS", manifest(members))]:
            info = ZipInfo(name, (2026, 12, 3, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            z.writestr(info, data, compress_type=ZIP_DEFLATED, compresslevel=9)
    (out / f"ARCHIVE-{VERSION}.sha256").write_bytes(manifest([(archive.name, archive.read_bytes())]))


if __name__ == "__main__":
    main()
