#!/usr/bin/env python3
"""Verify that exported image filesystems differ by exactly the allowlisted paths."""
import hashlib
import json
import pathlib
import sys
import tarfile


def inventory(name):
    entries = {}
    with tarfile.open(name, 'r|*') as tar:
        for item in tar:
            path = pathlib.PurePosixPath(item.name).as_posix().lstrip('/')
            if path in entries:
                raise ValueError(f'duplicate tar entry: {path}')
            digest = ''
            if item.isfile():
                with tar.extractfile(item) as src:
                    h = hashlib.sha256()
                    while data := src.read(1024 * 1024):
                        h.update(data)
                    digest = h.hexdigest()
            # mtime is not application content; a COPY layer may stamp ancestors.
            entries[path] = (item.type, item.mode, item.uid, item.gid, item.linkname,
                             item.devmajor, item.devminor, digest)
    return entries


old, new = map(inventory, sys.argv[1:3])
allowed = set(json.loads(pathlib.Path(sys.argv[3]).read_text()))
changed = {p for p in old.keys() | new.keys() if old.get(p) != new.get(p)}
print(f'RootFS: {len(old)} → {len(new)} entries; unchanged: {len(old.keys() & new.keys()) - len(changed & old.keys() & new.keys())}; changed: {len(changed)}')
for path in sorted(changed):
    print(('EXPECTED' if path in allowed else 'UNEXPECTED'), path)
for path in sorted(allowed - changed):
    print('MISSING CHANGE', path)
sys.exit(changed != allowed)
