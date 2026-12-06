#!/usr/bin/env python3
"""Prepare the voice-budget overlay for facade-gateway-policy-20261205.

That image predates the parallel turn-stream work in the checkout. Preserve
its transparent proxy and omit those instrumentation changes from the overlay.
Usage: build-voice-budget-overlay.py BUILT_DIST LIVE_DIST_SNAPSHOT OUTPUT_DIST
"""
import re
import shutil
import sys
from pathlib import Path

built, live, out = map(Path, sys.argv[1:])
files = (
    'db.js', 'loop/brain.js', 'loop/runner.js', 'loop/voice.js', 'openclaw/client.js',
    'openclaw/shared-chat.js', 'voice/budget.js', 'voice/http-turn.js', 'voice/probe.js',
    'routes/admin.js', 'routes/data.js', 'dryrun-route.js',
)


def substitute(text, pattern, replacement=''):
    text, count = re.subn(pattern, replacement, text, count=1, flags=re.MULTILINE | re.DOTALL)
    if count != 1:
        raise ValueError(f'expected overlay boundary not found: {pattern}')
    return text


for name in files:
    source = built / name
    target = out / name
    target.parent.mkdir(parents=True, exist_ok=True)
    if name not in ('routes/admin.js', 'routes/data.js', 'dryrun-route.js'):
        shutil.copyfile(source, target)
        continue
    text = substitute(source.read_text(), r'^import [^\n]+voice/realtime\.js[^\n]*\n')
    if name == 'routes/admin.js':
        text = substitute(text, r'^const qTurnStation .*?^\}\);\n')
    if name == 'routes/data.js':
        prod = (live / name).read_text()
        old_proxy = re.search(r'^async function proxyToLiteLLM.*?(?=^dataRouter.post)', prod, re.MULTILINE | re.DOTALL)[0]
        text = substitute(text, r'^import \{ pipeline \}[^\n]*\n')
        text = substitute(text, r'^async function proxyToLiteLLM.*?(?=^dataRouter.post)', lambda _: old_proxy)
        text = substitute(text, r'^    const \{ station \} = req\.authedStation;\n    const lastUser = .*?(?=^    const run =)', '')
        text = substitute(text, r'^    if \(typeof lastUser\?\.content.*?(?=^\}\);)', '    void run();\n')
    # Remove standalone instrumentation and simple conditional hook guards.
    text = re.sub(r'^ +if [^\n{]+\n +failedStage\([^\n]*\);\n', '', text, flags=re.MULTILINE)
    text = re.sub(r'^ +(?:failedStage|selectedRoute)\([^\n]*\);\n', '', text, flags=re.MULTILINE)
    if re.search(r'\b(?:withVoiceTurn|failedStage|selectedRoute|startModelCall|realtimeEnabled|CURSOR_RE|serveTurnStream)\b', text):
        raise ValueError(f'leftover turn-stream references in {name}')
    target.write_text(text)
