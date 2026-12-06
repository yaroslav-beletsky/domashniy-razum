#!/usr/bin/env python3
"""Копия AGENT_ADMIN_TOKEN из runtime.env в файл адаптера.

Значение не печатает. runtime.env не меняет. Повторный запуск перезаписывает
только agent-admin.token. Ожидаемая длина после снятия кавычек — 48.
"""

import os
import stat
import sys
from pathlib import Path

src = Path(os.environ.get(
    "AGENT_RUNTIME_ENV",
    str(Path.home() / "Documents/docker/station-llm-prod/secrets/agent/runtime.env"),
))
dest = Path(os.environ.get(
    "AGENT_ADMIN_TOKEN_OUT",
    str(Path.home() / "Documents/docker/station-llm-prod/secrets/ha-bridge/agent-admin.token"),
))

if not src.is_file():
    print("нет runtime.env", file=sys.stderr)
    sys.exit(1)

value = None
for line in src.read_text().splitlines():
    if line.startswith("AGENT_ADMIN_TOKEN="):
        raw = line.split("=", 1)[1].strip()
        if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in "\"'":
            raw = raw[1:-1]
        value = raw.replace("\r", "").replace("\n", "").strip()
        break

if not value:
    print("AGENT_ADMIN_TOKEN пуст или отсутствует", file=sys.stderr)
    sys.exit(1)

dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
tmp = dest.with_suffix(".token.tmp")
tmp.write_text(value + "\n")
os.chmod(tmp, 0o600)
tmp.replace(dest)
os.chmod(dest, 0o600)

mode = stat.S_IMODE(dest.stat().st_mode)
length = len(value)
print(f"записано {dest}")
print(f"длина {length} права {mode:03o}")
if length != 48 or mode != 0o600:
    print("отказ: длина или права не те", file=sys.stderr)
    sys.exit(1)
