"""Synthetic tar/restore with Supervisor 2026.11.0 Path.match semantics.

Not SecureTar, HA OS, or a test of the operator's backup profiles.
"""
import ast
import io
import tarfile
import tempfile
from pathlib import Path, PurePath

app = Path(__file__).resolve().parents[1] / "app/fregat_dialogue"
exclude = ast.literal_eval(next(
    line.split(":", 1)[1].strip() for line in (app / "config.yaml").read_text().splitlines()
    if line.startswith("backup_exclude:")
))


def archive(source, files):
    for name, blob in files.items():
        path = source / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(blob)
        path.chmod(0o400)
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w") as tar:
        tar.add(source, arcname="data", filter=lambda entry: None if any(
            (source / PurePath(entry.name).relative_to("data")).match(pattern) for pattern in exclude
        ) else entry)
    return output


control = b"f" * 64 + b"\n"
for payload in (b"dialogue-backup-canary-v1\n" + control, b"SYNTHETIC-PRIVATE-KEY-FIXTURE"):
    with tempfile.TemporaryDirectory() as work:
        source = Path(work) / "source"
        # Also inject defensive temp-name fixtures. Production never creates these.
        data = archive(source, {"backup-canary-control.txt": control, "options.json": b"{}",
                                "projection-key.pem": payload, ".projection-key.pem.tmp": payload,
                                "projection-key.pem.staging": payload, "sub/projection-key.pem.tmp": payload})
        assert payload not in data.getvalue()
        data.seek(0)
        with tarfile.open(fileobj=data, mode="r:") as tar:
            assert not any("projection-key.pem" in e.name or "projection-key.pem" in e.linkname for e in tar)
            tar.extractall(Path(work) / "restore", filter="tar")
        restored = Path(work) / "restore/data"
        assert (restored / "backup-canary-control.txt").read_bytes() == control
        assert (restored / "backup-canary-control.txt").stat().st_mode & 0o777 == 0o400
        assert not list(restored.rglob("*projection-key.pem*"))
print("PASS: synthetic tar and restore (canary, key, defensive temp names)")
