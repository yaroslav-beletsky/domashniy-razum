"""Validate complete rendered compose models. Do not output configuration."""
import json
from pathlib import Path, PurePosixPath
import subprocess
import sys

VOL = 'station-vision-rpc'
TARGET = '/run/station-vision'
PLUGIN = '/opt/station/plugins/station-vision-model'
CONFIG = '/opt/station/config'
STATE = '/home/node/.openclaw'


def overlaps(a, b):
    return a == b or a in b.parents or b in a.parents


def plugin_mount(mount, plugin_dir):
    return overlaps(PurePosixPath(mount['target']), PurePosixPath(PLUGIN)) or (
        mount.get('type') == 'bind' and overlaps(Path(mount['source']).resolve(), plugin_dir))


def check_detached_plugin(project, plugin_dir):
    directory = Path(plugin_dir).resolve(strict=True)
    if any(plugin_mount(m, directory) for s in project['services'].values() for m in s.get('volumes', [])):
        raise ValueError()


def check_plugin(project, plugin_dir, config_dir):
    plugin_dir = Path(plugin_dir).resolve(strict=True)
    config_dir = Path(config_dir).resolve(strict=True)
    if not plugin_dir.is_dir() or overlaps(plugin_dir, config_dir):
        raise ValueError()
    for service_name, service in project['services'].items():
        mounts = service.get('volumes', [])
        candidates = [m for m in mounts if plugin_mount(m, plugin_dir)]
        if service_name != 'openclaw-gateway':
            if candidates:
                raise ValueError()
            continue
        [plugin] = candidates
        [config] = [m for m in mounts if m['target'] == CONFIG]
        [state] = [m for m in mounts if m['target'] == STATE]
        if (plugin.get('type') != 'bind' or plugin['target'] != PLUGIN or plugin.get('read_only') is not True
                or not Path(plugin['source']).is_absolute() or Path(plugin['source']).resolve(strict=True) != plugin_dir
                or config.get('type') != 'bind' or Path(config['source']).resolve(strict=True) != config_dir):
            raise ValueError()
        if state.get('type') == 'bind':
            state_dir = Path(state['source']).resolve(strict=True)
        elif state.get('type') == 'volume':
            definition = project['volumes'][state['source']]
            if definition.get('driver', 'local') != 'local' or definition.get('driver_opts') or state.get('volume', {}).get('subpath'):
                raise ValueError()
            [volume] = json.loads(subprocess.check_output(['docker', 'volume', 'inspect', definition['name']], stderr=subprocess.DEVNULL))
            if volume['Driver'] != 'local' or volume['Options'] or not Path(volume['Mountpoint']).is_absolute():
                raise ValueError()
            state_dir = Path(volume['Mountpoint']).resolve()
        else:
            raise ValueError()
        if overlaps(plugin_dir, state_dir):
            raise ValueError()


def check_detached(projects):
    for project in projects:
        definitions = project.get('volumes', {})
        aliases = {key for key, value in definitions.items() if key == VOL or value.get('name') == VOL}
        for service in project['services'].values():
            if service.get('volumes_from') or '31040' in map(str, service.get('group_add', [])):
                raise ValueError()
            if str(service.get('user', '')).split(':', 1)[-1] == '31040':
                raise ValueError()
            for mount in service.get('volumes', []):
                target = PurePosixPath(mount['target'])
                if mount.get('source') in aliases or mount.get('source') == VOL or any(overlaps(target, PurePosixPath(p)) for p in (TARGET, PLUGIN)):
                    raise ValueError()


def check(project, expected, readonly):
    definitions = project.get('volumes', {})
    if not definitions.get(VOL, {}).get('external') or definitions[VOL].get('name') != VOL:
        raise ValueError()
    aliases = {key for key, defn in definitions.items() if key == VOL or defn.get('name') == VOL}
    for name, service in project['services'].items():
        # Inherited mounts are not expanded in the rendered model.
        if service.get('volumes_from'):
            raise ValueError()
        groups = [str(x) for x in service.get('group_add', [])]
        identity = str(service.get('user', '')).split(':', 1)
        if ('31040' in groups) != (readonly and name == expected) or identity[-1] == '31040':
            raise ValueError()
        mounts = [v for v in service.get('volumes', []) if v.get('source') in aliases or v.get('target') == TARGET]
        if name != expected:
            if mounts:
                raise ValueError()
            continue
        if len(mounts) != 1:
            raise ValueError()
        m = mounts[0]
        if m.get('type') != 'volume' or m.get('source') != VOL or m.get('target') != TARGET or bool(m.get('read_only')) != readonly:
            raise ValueError()
    if expected not in project['services']:
        raise ValueError()


if __name__ == '__main__':
    try:
        def load(path):
            with open(path) as stream:
                return json.load(stream)
        if len(sys.argv) == 4 and sys.argv[1] == '--detached':
            gateway, agent = map(load, sys.argv[2:])
            if 'openclaw-gateway' not in gateway['services'] or 'agent' not in agent['services']:
                raise ValueError()
            check_detached((gateway, agent))
        else:
            gw_file, agent_file, plugin_dir, config_dir = sys.argv[1:]
            gateway, agent = load(gw_file), load(agent_file)
            check(gateway, 'openclaw-gateway', False)
            check(agent, 'agent', True)
            check_plugin(gateway, plugin_dir, config_dir)
            check_detached_plugin(agent, plugin_dir)
    except Exception:
        sys.exit('Vision Compose preflight refused (mount, plugin bind or group).')
    print('Vision Compose preflight passed.')
