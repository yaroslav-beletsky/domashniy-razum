#!/usr/bin/env python3
"""Compare-and-set the image pin of the `agent` Compose service, nothing else."""
import os
import re
import stat
import sys
import tempfile
from pathlib import Path

path, old, new = Path(sys.argv[1]), *sys.argv[2:]
before = path.read_bytes()
text = before.decode()
section = re.search(r'^  agent:\s*\n.*?(?=^  \S|^\S|\Z)', text, re.M | re.S)
if not section:
    sys.exit('agent service not found')
pattern = rf'^(    image:[ \t]*){re.escape(old)}([ \t]*(?:#.*)?)$'
changed, count = re.subn(pattern, lambda m: m[1] + new + m[2], section[0], flags=re.M)
if count != 1:
    sys.exit('agent image pin differs from expected; no changes made')
fd, tmp = tempfile.mkstemp(prefix='.agent-compose-', dir=path.parent)
try:
    with os.fdopen(fd, 'wb') as fp:
        fp.write((text[:section.start()] + changed + text[section.end():]).encode())
    os.chmod(tmp, stat.S_IMODE(path.stat().st_mode))
    if path.read_bytes() != before:
        sys.exit('compose changed concurrently; no changes made')
    os.replace(tmp, path)
finally:
    if os.path.exists(tmp):
        os.unlink(tmp)
