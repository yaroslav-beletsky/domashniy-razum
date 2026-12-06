"""Offline verdict for one already opened/decrypted Supervisor backup.

No extraction, no printing filenames or data. Reject unsupported/opaque archives.
Run only against a protected offline copy in the documented canary exercise.
"""

import argparse
import os
from pathlib import PurePosixPath
import re
import sys
import tarfile
from tempfile import TemporaryFile

EXCLUDED = b"FREGAT-APP-EXCLUDED-CANARY-v1-"
CONTROL = b"FREGAT-APP-INCLUDED-CONTROL-v1-"
APP = "local_fregat_dialogue_fixture"
SUFFIXES = (".tar", ".tar.gz", ".tgz", ".tar.zst", ".tar.xz", ".tar.bz2")


class Rejected(Exception):
    pass


def inspect(source, nonce):
    if not re.fullmatch(rb"[a-f0-9]{32}", nonce):
        raise Rejected
    excluded = EXCLUDED + nonce
    expected = CONTROL + nonce + b"\n"
    checked = 0
    control = 0
    files = 0

    def level(stream, depth, scope=False):
        nonlocal checked, control, files
        if depth > 4:
            raise Rejected
        with tarfile.open(fileobj=stream, mode="r|*") as archive:
            for entry in archive:
                path = PurePosixPath(entry.name)
                name = path.name
                if path.is_absolute() or ".." in path.parts:
                    raise Rejected
                link = PurePosixPath(entry.linkname).name
                if any(n in {"server-key.pem", "core-reader.pem"} or n.startswith(".server-key-") for n in (name, link)):
                    raise Rejected
                if entry.isdir() or entry.issym() or entry.islnk():
                    continue
                if not entry.isreg():
                    raise Rejected
                files += 1
                if files > 500_000:
                    raise Rejected
                reader = archive.extractfile(entry)
                if reader is None:
                    raise Rejected
                with reader:
                    if name.endswith(SUFFIXES):
                        is_app = depth == 0 and any(name == APP + ext for ext in SUFFIXES)
                        checked += is_app
                        # Seekable copy of a member may contain unrelated secrets: offline
                        # operator must provide a private encrypted scratch directory.
                        with TemporaryFile() as child:
                            while block := reader.read(1024 * 1024):
                                child.write(block)
                            child.seek(0)
                            level(child, depth + 1, scope or is_app)
                    else:
                        if depth == 0 and name.endswith((".aes", ".enc", ".zip", ".gz", ".zst", ".xz", ".bz2")):
                            raise Rejected
                        is_control = scope and path.parts[-2:] == ("data", "backup-control.txt")
                        if is_control:
                            if entry.size != len(expected) or reader.read(len(expected)) != expected:
                                raise Rejected
                            control += 1
                        overlap = b""
                        while block := reader.read(1024 * 1024):
                            if excluded in overlap + block:
                                raise Rejected
                            overlap = block[-(len(excluded) - 1):]

    level(source, 0)
    return checked == 1 and control == 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", help="local, already opened/decrypted backup TAR")
    parser.add_argument("nonce", help="public 32 lowercase hex characters unique to the canary run")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        with open(args.archive, "rb") as source:
            ok = inspect(source, args.nonce.encode("ascii"))
    except Exception:
        ok = False  # No archive data in the output, including parser exceptions.
    if not ok:
        print("FAIL / NO-GO: exclusion or control could not be established", file=sys.stderr)
        return 1
    print("PASS: App control present; excluded names and payload absent in inspected TAR members")
    return 0


if __name__ == "__main__":
    sys.exit(main())
