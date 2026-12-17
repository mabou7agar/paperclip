import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import prepare as op


class ComposerEvent(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.source = root / 'inputs'
        self.source.mkdir()
        self.package = dict(name='demo/sdk', version='v1', source={'reference': 'one'})
        (self.source / 'composer.lock').write_text(json.dumps({'packages': [], 'packages-dev':[self.package]}))
        (self.source / 'composer.json').write_text('{}')
        config = root / 'projects/demo/project.env'
        config.parent.mkdir(parents=True)
        config.write_text('BF_TEST_IMAGE=demo:1\n')
        self.key = 'a' * 64
        self.entry = root / 'cache/demo/vendor' / self.key
        self.args = ('demo', self.source, 'b'*40, op.verify_source(self.source), root)
        self.builds = self.validations = 0
        self.image = 'sha256:' + 'e'*64
        def fake_run(*args, **kwargs):
            if args[0] == op.DEPS:
                return self.key
            if args[0] == 'docker':
                return self.image
            if args[1] == 'netcreate' or args[1] == 'network':
                return ''
            self.assertEqual(args[1:3], ('heavy', '--'))
            if args[3] == op.DEPS:
                self.builds += 1
                self.publish()
                return ''
            self.assertIn('--network=none', args)
            self.validations += 1
            return '8.4.1\n[{"name":"php","version":"8.4.1","status":"success"}]'
        mock = patch.multiple(op, ROOT=root, run=fake_run)
        mock.start()
        self.addCleanup(mock.stop)

    def publish(self):
        (self.entry / 'composer').mkdir(exist_ok=True, parents=True)
        (self.entry / 'composer/installed.json').write_text(json.dumps({'packages':[self.package]}))
        self.entry.with_suffix('.ok').touch()

    def test_cold_then_duplicate(self):
        self.assertFalse(op.prepare(*self.args)['reused'])
        self.assertTrue(op.prepare(*self.args)['reused'])
        self.assertEqual((self.builds, self.validations), (1,1))

    def test_warm_and_drift(self):
        self.publish()
        op.prepare(*self.args)
        self.assertEqual(self.builds, 0)
        self.image += 'x'
        with self.assertRaisesRegex(ValueError, 'image drift'):
            op.prepare(*self.args)

    def test_wrong_ref(self):
        self.package['source']['reference'] = 'changed'
        self.publish()
        with self.assertRaisesRegex(ValueError, 'package mismatch'):
            op.prepare(*self.args)
        self.assertEqual(self.validations, 0)

    def test_interruption_even_after_marker(self):
        with patch.object(op, 'build', side_effect=TimeoutError) as build:
            with self.assertRaises(TimeoutError):
                op.prepare(*self.args)
            self.publish()
            with self.assertRaisesRegex(ValueError, 'unsettled'):
                op.prepare(*self.args)
            build.assert_called_once()

    def test_changed_inputs(self):
        (self.source / 'packages').symlink_to(self.source)
        with self.assertRaises(ValueError):
            op.prepare(*self.args)
        self.assertEqual(self.builds, 0)

    def test_concurrent(self):
        with patch.object(op, 'build', side_effect=lambda *args: op.prepare(*self.args)):
            with self.assertRaises(BlockingIOError):
                op.prepare(*self.args)
