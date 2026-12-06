import io
from pathlib import Path
import sys
import tarfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from check_backup import APP, CONTROL, EXCLUDED, Rejected, inspect

NONCE = b"0123456789abcdef0123456789abcdef"


def archive(items):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        for name, body in items.items():
            item = tarfile.TarInfo(name)
            item.size = len(body)
            tar.addfile(item, fileobj=io.BytesIO(body))
    return out.getvalue()


class Backup(unittest.TestCase):
    def test_control_and_leaks(self):
        control = {"./data/backup-control.txt": CONTROL + NONCE + b"\n"}
        app = f"{APP}.tar.gz"
        self.assertTrue(inspect(io.BytesIO(archive({app: archive(control), "homeassistant.tar.gz": archive({"data/file": b"safe"})})), NONCE))
        self.assertFalse(inspect(io.BytesIO(archive({app: archive({})})), NONCE))
        for path, body in [("data/.server-key-anything", b"anything"), ("data/server-key.pem", b"other"), ("unrelated", b"x" * (1024*1024 - 5) + EXCLUDED + NONCE)]:
            with self.assertRaises(Rejected):
                inspect(io.BytesIO(archive({app: archive(control), "homeassistant.tar.gz": archive({path: body})})), NONCE)

    def test_opaque_inner_refused(self):
        with self.assertRaises(tarfile.ReadError):
            inspect(io.BytesIO(archive({f"{APP}.tar.gz": b"unopened securetar body"})), NONCE)
