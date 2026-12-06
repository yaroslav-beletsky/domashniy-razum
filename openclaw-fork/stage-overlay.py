#!/usr/bin/env python3
"""Rebind compiled patch chunks to the unchanged stock chunk graph."""
import collections
import json
import pathlib
import posixpath
import re
import sys
import tarfile

REGION = re.compile(r'^//#region (.*)', re.M)
HASH = re.compile(r'-[\w-]{8}\.mjs$')
REF = re.compile(r'''(["'])((?:\./|\.\./)[^"'\n ]+\.mjs)\1''')
DIRECT = {
    'src/agents/provider-transport-fetch.ts',
    'src/gateway/openai-compatible-agent-run.ts',
    'src/gateway/openai-http.ts',
    'src/gateway/server-methods/chat-send-commentary-media.ts',
    'src/infra/host-env-security-policy.json',
}
NEW = {
    'src/gateway/server-methods/assistant-managed-media.ts',
    'src/gateway/server-methods/station-scene-media.ts',
    'src/shared/station-scene-receipt.ts',
}
SHIMS = {'agent-DBHUfrae.mjs': 'agent-ktimBXFM.mjs', 'io-BXIO1T34.mjs': 'io-EcA9tdz8.mjs'}


def load(name):
    with tarfile.open(name) as archive:
        return {m.name: archive.extractfile(m).read().decode() for m in archive if m.isfile()}


def signature(name, text):
    return HASH.sub('.mjs', name), tuple(REGION.findall(text))


stock, patched = map(load, sys.argv[1:3])
out = pathlib.Path(sys.argv[3])
index = collections.defaultdict(list)
for name, text in stock.items():
    index[signature(name, text)].append(name)
mapping = {n: n for n in patched.keys() & stock.keys()}
for name, text in patched.items():
    matches = index[signature(name, text)]
    if name not in mapping and len(matches) == 1:
        mapping[name] = matches[0]
for new, old in SHIMS.items():
    assert new in patched and old in stock and new not in mapping
    mapping[new] = old
selected = {name: set(REGION.findall(text)) for name, text in patched.items()}
added = {name for name, regions in selected.items() if regions & NEW}
replaced = {name for name, regions in selected.items() if regions & DIRECT}
assert len(added) == 3 and len(replaced) == 8
assert set.union(*(selected[n] for n in added)) == NEW
assert set.union(*(selected[n] for n in replaced)) >= DIRECT
assert not added & stock.keys()
mapping.update({name: name for name in added})


def rebind(name, text):
    parent = posixpath.dirname(name) or '.'

    def replace(match):
        dep = posixpath.normpath(posixpath.join(parent, match[2]))
        if dep not in mapping:
            raise ValueError(f'{name}: unmapped compiled import {dep}')
        rel = posixpath.relpath(mapping[dep], parent)
        return match[1] + (rel if rel.startswith('.') else './' + rel) + match[1]

    return REF.sub(replace, text)


for new, old in SHIMS.items():
    assert rebind(new, patched[new]) == stock[old], f'shim changed: {new}'
allow = []
for name in sorted(added | replaced):
    target = mapping[name]
    text = rebind(name, patched[name])
    if name in replaced:
        old = stock[target]
        assert old != text
        assert re.findall(r'^export .*', old, re.M) == re.findall(r'^export .*', text, re.M), target
    output = out / 'dist' / target
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(text)
    output.chmod(0o644)
    allow.append('app/dist/' + target)
print(json.dumps(sorted(allow), indent=2))
