"""Read-only preview from checked host/container bytes and Gateway revisions."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ID = 'station-vision-model'
PATH = '/opt/station/plugins/station-vision-model'


def revision(snapshot):
    token = snapshot.get('hash')
    persisted = snapshot.get('configRevisionHash')
    if (snapshot.get('valid') is not True or not isinstance(token, str)
            or not re.fullmatch(r'hmac-sha256:v1:[A-Za-z0-9_-]{43}', token)
            or not isinstance(persisted, str) or not persisted
            or persisted != snapshot.get('appliedConfigHash')):
        raise ValueError('invalid revision or unapplied config')
    return token, persisted


def checked(directory, host):
    files = [directory / name for name in ('host', 'container-before', 'container-after')]
    for path in [*files, host]:
        subprocess.run(['cmp', '-s', str(files[0]), str(path)], check=True)
    before, after = [json.loads((directory / name).read_bytes()) for name in ('first', 'fresh')]
    if revision(before) != revision(after):
        raise ValueError('config revision changed during preview')
    return json.loads(files[0].read_bytes()), revision(after)[0]


def plan(cfg, token, runtime):
    plugins = cfg.get('plugins', {})
    paths = plugins.get('load', {}).get('paths', [])
    allow = plugins.get('allow', [])
    if allow != []:
        raise SystemExit('Vision enable stopped: plugins.allow is already nonempty or invalid; review with owner.')
    records = runtime.get('plugins')
    if not isinstance(records, list) or any(p['runtime']['state'] not in ('active', 'service-failed', 'disabled', 'unloaded') for p in records):
        raise ValueError('plugin inventory unavailable')
    if any(p['runtime']['state'] in ('active', 'service-failed') for p in records):
        raise SystemExit('Vision enable stopped: Gateway already has active or service-failed plugins.')
    if plugins.get('enabled') is not False:
        raise SystemExit('Vision enable stopped: expected global plugins.enabled=false before window.')
    if ID in plugins.get('deny', []):
        raise ValueError('plugin denied')
    if PATH in paths or ID in plugins.get('entries', {}) or ID in allow:
        raise ValueError('plugin already configured, review manually')
    vision = cfg['agents']['entries']['vision']
    model = vision.get('model', {})
    if not isinstance(model, dict):
        raise ValueError('legacy scalar vision model; manual review required')
    forward = {'plugins': {'enabled': True, 'allow': [ID], 'load': {'paths': [*paths, PATH]}, 'entries': {ID: {'enabled': True}}}}
    if 'primary' not in model:
        forward['agents'] = {'entries': {'vision': {'model': {'primary': 'cx-gpt-6-luna'}}}}
    # Never print the actual arrays, existing alias, raw config, or baseHash.
    return {'diff': {'appendPath': PATH, 'exclusiveAllow': ID, 'enableEntry': ID,
                     'setInitialModel': 'primary' not in model, 'enableGlobalPlugins': True,
                     'previousAllowPresent': 'allow' in plugins},
            'forward': {'raw': json.dumps(forward), 'baseHash': token, 'response': 'summary'},
            'previousPaths': paths, 'previousEnabled': plugins['enabled'], 'previousAllow': plugins.get('allow'),
            'previousModel': model, 'previousModelPresent': 'model' in vision}


def write_private(output, result):
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as stream:
        json.dump(result, stream)


def rollback(cfg, token, release, form):
    original = json.loads(release['forward']['raw'])
    current = cfg['plugins']
    expected = original['plugins']
    if current.get('allow') != [ID]:
        raise SystemExit('Vision rollback stopped: plugins.allow is not exactly the Vision singleton.')
    if (current.get('entries', {}).get(ID) != expected['entries'][ID]
            or current.get('enabled') is not True
            or release['previousEnabled'] is not False or release['previousAllow'] not in (None, [])):
        raise ValueError('plugin fields changed since forward plan')
    previous_paths = release['previousPaths']
    paths = current.get('load', {}).get('paths', [])
    if not isinstance(previous_paths, list) or PATH in previous_paths or expected['load']['paths'] != [*previous_paths, PATH]:
        raise ValueError('invalid forward path record')
    if not isinstance(paths, list):
        raise ValueError('invalid current paths')
    if form == 'primary':
        if paths != [*previous_paths, PATH]:
            raise SystemExit('Vision rollback stopped: plugin path array changed; review fallback separately.')
        plugin = {'load': {'paths': [p for p in paths if p != PATH]}, 'entries': {ID: None}}
    elif form == 'fallback':
        if paths == [*previous_paths, PATH] or PATH not in paths:
            raise SystemExit('Vision fallback stopped: expected a changed array still containing the plugin path.')
        plugin = {'entries': {ID: {'enabled': False}}}
    else:
        raise ValueError('unknown rollback form')
    plugin.update(enabled=release['previousEnabled'], allow=release['previousAllow'])
    vision = cfg['agents']['entries']['vision']
    model = vision.get('model', {})
    old = release['previousModel']
    if not isinstance(model, dict) or not isinstance(old, dict):
        raise ValueError('legacy scalar vision model; manual review required')
    undo = {'plugins': plugin}
    if ('primary' in model, model.get('primary')) != ('primary' in old, old.get('primary')):
        model_patch = {'primary': old.get('primary')}
        if not release['previousModelPresent'] and set(model) == {'primary'}:
            model_patch = None
        undo['agents'] = {'entries': {'vision': {'model': model_patch}}}
    params = {'raw': json.dumps(undo), 'baseHash': token, 'response': 'summary'}
    params['replacePaths'] = ['plugins.load.paths', 'plugins.allow'] if form == 'primary' else ['plugins.allow']
    return {'diff': {'rollbackForm': form, 'restorePreviousPathArray': form == 'primary',
                     'restorePrimary': 'agents' in undo, 'restoreGlobalPolicy': True,
                     'missingBindWarningExpected': form == 'fallback'},
            'params': params}


if __name__ == '__main__':
    try:
        mode = sys.argv[1]
        if mode == '--rollback':
            directory, host, release, output = map(Path, sys.argv[2:6])
            cfg, token = checked(directory, host)
            result = rollback(cfg, token, json.loads(release.read_bytes()), sys.argv[6])
            if len(sys.argv) == 8 and result != json.loads(Path(sys.argv[7]).read_bytes()):
                raise ValueError('rollback preview no longer matches')
            if len(sys.argv) not in (7, 8):
                raise ValueError('invalid arguments')
            print(json.dumps(result['diff']))
            write_private(output, result)
            print('Rollback preflight only. No changes applied.')
            sys.exit(0)
        if mode == '--verify':
            directory, host, response = map(Path, sys.argv[2:])
            _, token = checked(directory, host)
            result = json.loads(response.read_bytes())
            if result.get('ok') is not True or result.get('hash') != token:
                raise ValueError('patch result does not match live revision')
            print('Config bytes and new Gateway revision match.')
            sys.exit(0)
        directory, host, output = map(Path, sys.argv[1:4])
        cfg, token = checked(directory, host)
        result = plan(cfg, token, json.loads((directory / 'plugins').read_bytes()))
        if len(sys.argv) == 5:
            # Recheck just before a manual apply; never refresh a stale plan silently.
            if result != json.loads(Path(sys.argv[4]).read_bytes()):
                raise ValueError('preview no longer matches')
        elif len(sys.argv) != 4:
            raise ValueError('invalid arguments')
        print(json.dumps(result['diff']))
        write_private(output, result)
        print('Vision config bytes and Gateway revisions match; no changes applied.')
    except Exception:
        sys.exit('Vision config preview refused; no changes applied.')
