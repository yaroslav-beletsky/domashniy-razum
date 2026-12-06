"""Render rollback Compose from local protected snapshots; never print environment values."""
import json
import os
from pathlib import Path
import stat
import subprocess
import sys


def make():
    base, work = map(Path, sys.argv[1:3])
    token_file = Path(sys.argv[3]).expanduser().resolve() if len(sys.argv) == 4 else None
    spec = json.loads((base / 'clients-metadata.json').read_text())
    config = {'services': {}, 'volumes': {}, 'networks': {}}
    if token_file:
        info = token_file.stat()
        assert info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600
        token = token_file.read_text().strip()
        assert token and '\n' not in token
    for role, meta in spec.items():
        wanted = meta['image_id']
        actual = subprocess.check_output(['docker', 'image', 'inspect', '-f', '{{.Id}}', meta['image']], text=True).strip()
        assert actual == wanted
        env = dict.fromkeys(meta['env_names'], 'check-only')
        if token_file:
            old = json.loads((base / 'before' / (meta['name'] + '.json')).read_text())[0]
            env = dict(entry.split('=', 1) for entry in old['Config']['Env'])
            if role == 'panel':
                assert token != env['AGENT_ADMIN_TOKEN']
                env['AGENT_ADMIN_TOKEN'] = token
            else:
                # The operator installs the new shared rollback token on the original bind before running.
                mount = next(m for m in meta['mounts'] if m['target'] == env['AGENT_ADMIN_TOKEN_FILE'])
                assert Path(mount['source']).read_text().strip() == token
            for mount in meta['mounts']:
                if mount['type'] == 'bind' and mount['source'].startswith('/Users/'):
                    assert Path(mount['source']).exists()
        env = {k: v.replace('$', '$$') for k, v in env.items()}
        service = dict(container_name=meta['name'], image=meta['image'], user=meta['user'], working_dir=meta['workdir'],
                       entrypoint=meta['entrypoint'], command=meta['command'], environment=env, networks=meta['networks'],
                       ports=meta['ports'], volumes=meta['mounts'], restart=meta['restart'])
        if role == 'panel':
            service['entrypoint'] = ['sh', '/run/station-panel-entry.sh']
            service['volumes'].append(dict(type='bind', source=str(base / 'panel-admin-entry.sh'),
                                           target='/run/station-panel-entry.sh', read_only=True,
                                           bind={'create_host_path': False}))
        config['services'][role] = service
        for net in meta['networks']:
            config['networks'][net] = {'external': True}
        for mount in meta['mounts']:
            if mount['type'] == 'volume':
                config['volumes'][mount['source']] = {'external': True}
    (work / 'clients.json').write_text(json.dumps(config))


if __name__ == '__main__':
    try:
        make()
    except Exception:
        sys.exit('Rollback preflight failed; check the protected backup, image pins, token file and mounts.')
