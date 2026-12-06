import copy
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).parent
C = runpy.run_path(str(ROOT / 'config-patch.py'))
M = runpy.run_path(str(ROOT / 'check-compose.py'))
TOKEN = 'hmac-sha256:v1:' + 'a' * 43
EMPTY = {'plugins': []}


class Preflight(unittest.TestCase):
    def test_preview_bytes_revisions_and_enable_guards(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)
            cfg = {'plugins': {'enabled': False}, 'agents': {'entries': {'vision': {}}}}
            sample = {'raw': None, 'valid': True, 'hash': TOKEN,
                      'configRevisionHash': 'persisted', 'appliedConfigHash': 'persisted'}
            for name in ('host', 'container-before', 'container-after', 'live'):
                (p / name).write_text(json.dumps(cfg))
            for name in ('first', 'fresh'):
                (p / name).write_text(json.dumps(sample))
            self.assertEqual(C['checked'](p, p / 'live'), (cfg, TOKEN))
            (p / 'plugins').write_text(json.dumps(EMPTY))
            result = subprocess.run([sys.executable, str(ROOT / 'config-patch.py'), d, str(p / 'live'), str(p / 'plan')], capture_output=True)
            self.assertEqual(result.returncode, 0)
            plugins = json.loads(json.loads((p / 'plan').read_bytes())['forward']['raw'])['plugins']
            self.assertTrue(plugins['enabled'])
            self.assertEqual(plugins['allow'], [C['ID']])
            for state in ('active', 'service-failed'):
                with self.assertRaises(SystemExit):
                    C['plan'](cfg, TOKEN, {'plugins': [{'runtime': {'state': state}}]})
            with self.assertRaises(SystemExit):
                C['plan'](cfg | {'plugins': {'enabled': False, 'allow': ['other']}}, TOKEN, EMPTY)
            for changed in ({'hash': TOKEN[:-1] + 'b'}, {'appliedConfigHash': 'other'}):
                (p / 'fresh').write_text(json.dumps(sample | changed))
                with self.assertRaises(ValueError):
                    C['checked'](p, p / 'live')
            (p / 'fresh').write_text(json.dumps(sample))
            (p / 'container-after').write_text('{}')
            with self.assertRaises(subprocess.CalledProcessError):
                C['checked'](p, p / 'live')

    def test_rollback_restores_array_and_refuses_concurrent_path_change(self):
        cfg = {'agents': {'entries': {'vision': {'model': {'primary': 'old'}}}}, 'plugins': {'enabled': False, 'load': {'paths': ['/other']}}}
        release = C['plan'](cfg, TOKEN, EMPTY)
        live = json.loads(release['forward']['raw'])
        live['agents'] = {'entries': {'vision': {'model': {'primary': 'new'}}}}
        params = C['rollback'](live, TOKEN, release, 'primary')['params']
        self.assertEqual(params['replacePaths'], ['plugins.load.paths', 'plugins.allow'])
        undo = json.loads(params['raw'])
        self.assertEqual(undo['plugins']['load']['paths'], ['/other'])
        self.assertIsNone(undo['plugins']['entries'][C['ID']])
        self.assertEqual(undo['agents']['entries']['vision']['model'], {'primary': 'old'})
        with self.assertRaises(SystemExit):
            C['rollback'](live, TOKEN, release, 'fallback')
        live['plugins']['load']['paths'].reverse()
        with self.assertRaisesRegex(SystemExit, 'path array changed'):
            C['rollback'](live, TOKEN, release, 'primary')
        live['plugins']['load']['paths'].reverse()
        live['plugins']['load']['paths'].append('/new')
        with self.assertRaises(SystemExit):
            C['rollback'](live, TOKEN, release, 'primary')
        params = C['rollback'](live, TOKEN, release, 'fallback')['params']
        self.assertEqual(params['replacePaths'], ['plugins.allow'])
        self.assertEqual(json.loads(params['raw'])['plugins'], {'enabled': False, 'allow': None, 'entries': {C['ID']: {'enabled': False}}})
        self.assertEqual(undo['plugins']['enabled'], False)
        self.assertIsNone(undo['plugins']['allow'])
        cfg['plugins']['allow'] = []
        with_empty = C['plan'](cfg, TOKEN, EMPTY)
        self.assertTrue(with_empty['diff']['previousAllowPresent'])
        self.assertFalse(release['diff']['previousAllowPresent'])
        self.assertEqual(json.loads(C['rollback'](live, TOKEN, with_empty, 'fallback')['params']['raw'])['plugins']['allow'], [])
        live['plugins']['allow'].append('other')
        for form in ('primary', 'fallback'):
            with self.assertRaisesRegex(SystemExit, 'plugins.allow'):
                C['rollback'](live, TOKEN, release, form)

    def test_only_exact_readonly_bind_outside_config_and_state(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            plugin, config, state = (root / s for s in ('plugin', 'config', 'state'))
            for p in (plugin, config, state):
                p.mkdir()
            mount = {'type': 'bind', 'source': str(plugin), 'target': M['PLUGIN'], 'read_only': True}
            project = {'services': {'openclaw-gateway': {'volumes': [mount,
                {'type': 'bind', 'source': str(config), 'target': M['CONFIG']},
                {'type': 'volume', 'source': 'state', 'target': M['STATE']},
            ]}}, 'volumes': {'state': {'name': 'mock-state'}}}
            def inspect(path):
                return patch.object(subprocess, 'check_output', return_value=json.dumps([
                    {'Driver': 'local', 'Options': None, 'Mountpoint': str(path)}]).encode())
            with inspect(state):
                M['check_plugin'](project, plugin, config)
                for change in ({'read_only': False}, {'target': '/elsewhere'}):
                    bad = copy.deepcopy(project)
                    bad['services']['openclaw-gateway']['volumes'][0].update(change)
                    with self.assertRaises(ValueError):
                        M['check_plugin'](bad, plugin, config)
                nested = config / 'plugin'
                nested.mkdir()
                with self.assertRaises(ValueError):
                    M['check_plugin'](project, nested, config)
            with inspect(plugin), self.assertRaises(ValueError):
                M['check_plugin'](project, plugin, config)


if __name__ == '__main__':
    unittest.main()
