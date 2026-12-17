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
            if 'build' in args:
                self.builds += 1
                self.publish()
                return ''
            self.assertIn('validate', args)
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

    def test_ready_with_open_claim_never_resumes(self):
        self.publish()
        ledger = self.args[-1] / 'receipts/demo' / self.key
        ledger.mkdir(parents=True)
        (ledger / 'ready.json').write_text(json.dumps(dict(imageId=self.image)))
        for claim in ('validation', 'attempt'):
            (ledger / claim).touch()
            for present in (True, False):
                self.publish()
                if not present:
                    self.entry.with_suffix('.ok').unlink()
                    (self.entry / 'composer/installed.json').unlink()
                    (self.entry / 'composer').rmdir()
                    self.entry.rmdir()
                with self.assertRaisesRegex(ValueError, 'unsettled'):
                    op.prepare(*self.args)
            (ledger / claim).unlink()
        self.assertEqual((self.builds, self.validations), (0,0))

    def test_cleanup_on_error(self):
        def commands(*args, **kwargs):
            if args[0] == op.DEPS:
                if args[1] == 'build': raise TimeoutError()
                return self.key
            if args[0] == "docker" and args[1] == "image": return self.image
            if args[1] == 'heavy':
                return op.admitted_build(*args[7:])
        with patch.dict(op.os.environ, BF_HEAVY_SLICE='example'), patch.object(op, 'run', side_effect=commands) as command:
            with self.assertRaises(TimeoutError):
                op.prepare(*self.args)
            network = next(c.args[2] for c in command.call_args_list if c.args[1] == "netcreate")
            command.assert_called_with('docker', 'network', 'rm', network)
            claim = self.args[-1] / 'receipts/demo' / self.key / 'attempt'
            self.assertEqual(json.loads(claim.read_bytes())['network'], network)

    def test_events(self):
        state = self.args[-1]
        (state / 'jobs').mkdir()
        (state / 'inbox').mkdir()
        with patch.object(op, 'process', side_effect=[ValueError(), {'ok': True}]) as handler:
            for i, name in enumerate(('hold.json','ready.json')):
                raw = json.dumps(dict(project='demo', revision=str(i), expected='x')).encode()
                path = state / 'inbox' / op.digest(raw)
                for _ in range(2):
                    path.write_bytes(raw)
                    op.consume(state)
                self.assertTrue((state / 'jobs' / path.name / name).is_file())
            self.assertEqual(handler.call_count, 2)

    def test_orphan_and_malformed_do_not_starve_independent_event(self):
        state = self.args[-1]
        (state / 'jobs').mkdir()
        inbox = state / 'inbox'
        inbox.mkdir()
        (inbox / '000').symlink_to(self.source)
        raw = b'{"project":"demo"}'
        job = state / 'jobs' / op.digest(raw)
        job.mkdir()
        (inbox / job.name).write_bytes(raw)
        valid = b'{"project":"second"}'
        (inbox / op.digest(valid)).write_bytes(valid)
        with patch.object(op, 'process', return_value={}) as handler:
            op.consume(state)
            handler.assert_called_once_with(project='second')
        self.assertEqual(next(job.glob('orphan-*')).read_bytes(), raw)
        self.assertTrue((job / 'hold.json').is_file())
        self.assertTrue(next((state / 'quarantine').iterdir()).is_symlink())
        self.assertFalse(list(inbox.iterdir()))

    def test_duplicate_sync_failure_preserves_request(self):
        state = self.args[-1]
        raw = b'{"project":"demo"}'
        job = state / 'jobs' / op.digest(raw)
        job.mkdir(parents=True)
        (job / 'request').write_bytes(raw)
        event = state / 'inbox' / job.name
        event.parent.mkdir()
        event.write_bytes(raw)
        import os
        import stat
        def fail_file(fd):
            if stat.S_ISREG(os.fstat(fd).st_mode):
                raise OSError('durability unknown')
        with patch.object(op.os, 'fsync', side_effect=fail_file):
            with self.assertRaises(OSError):
                op.consume(state)
        self.assertEqual(event.read_bytes(), raw)

    def test_network_create_timeout_holds_claim(self):
        original = op.run
        def interrupt(*args, **kwargs):
            if args[1] == 'heavy': return op.admitted_build(*args[7:])
            if args[1] == 'netcreate':
                raise TimeoutError()
            return original(*args, **kwargs)
        with patch.object(op, 'run', side_effect=interrupt) as command, patch.object(op, 'reconcile_network'):
            with self.assertRaises(TimeoutError):
                op.prepare(*self.args)
            claim = self.args[-1] / 'receipts/demo' / self.key / 'attempt'
            self.assertEqual(json.loads(claim.read_bytes())['network'],command.call_args.args[2])
            self.assertEqual(command.call_args.args[1], 'netcreate')

    def test_interrupted_parent_sync(self):
        state = self.args[-1]
        raw = b'{}'
        job = state / 'jobs' / op.digest(raw)
        job.mkdir(parents=True)
        event = state / 'inbox' / job.name
        event.parent.mkdir()
        event.write_bytes(raw)
        with patch.object(op, 'process') as handler, patch.object(op, 'sync_directory', side_effect=OSError) as sync:
            with self.assertRaises(OSError):
                op.consume(state)
            sync.assert_called_once_with(job.parent)
            handler.assert_not_called()
        self.assertEqual(event.read_bytes(), raw)

    def test_failure_after_rename(self):
        state = self.args[-1]
        raw = b'{}'
        job = state / 'jobs' / op.digest(raw)
        job.parent.mkdir()
        event = state / 'inbox' / job.name
        event.parent.mkdir()
        event.write_bytes(raw)
        sync = op.sync_directory
        def fail_once(path):
            if (job / 'ready.json').exists() and not (job / 'hold.json').exists():
                raise OSError()
            sync(path)
        with patch.object(op, 'process', return_value={}), patch.object(op, 'sync_directory', side_effect=fail_once):
            op.consume(state)
        self.assertTrue((job / 'hold.json').exists())
        self.assertTrue((job / 'disputed.json').exists())
        self.assertFalse((job / 'ready.json').exists())

    def test_daemon_lifecycle_inside_admission(self):
        for mode in ('timeout', 'uncertain', 'success'):
            cid = 'f'*64
            steps = []
            def daemon(docker, action, *args, **kwargs):
                steps.append(action)
                if action == 'create':
                    for token in ('--network=none','--entrypoint=/usr/bin/timeout','--cpus=1','pc-validation-123'):
                        self.assertIn(token, args)
                    return cid
                if action == 'ps':
                    self.assertIn('id='+cid, args)
                    return cid if mode == 'uncertain' else ''
                self.assertIn(cid, args)
                if action == 'start' and mode != 'success':
                    raise TimeoutError()
                return 'exited 0' if action == 'inspect' else 'receipt'
            with patch.object(op, 'run', side_effect=daemon), patch.object(op, 'reconcile_container'):
                def execute():
                    return op.validate_container(self.source, self.image, 'pc-validation-123')
                if mode == 'success':
                    self.assertEqual(execute(), 'receipt')
                else:
                    with self.assertRaises(TimeoutError if mode == 'timeout' else ValueError):
                        execute()
                self.assertEqual(steps[-2:], ['rm','ps'])

    def test_ambiguous_remove_retains_slot_until_operator_signal(self):
        import fcntl
        import signal
        from threading import Event, Thread
        lock = self.source.parent / 'fake-heavy-slot'
        waiting, release, finished = Event(), Event(), Event()
        def daemon(docker, action, *args, **kwargs):
            if action == 'create':
                return 'a'*64
            if action in ('start', 'rm'):
                raise TimeoutError()
            return '' if release.is_set() else 'a'*64
        def operator(signals):
            self.assertEqual(signals, {signal.SIGUSR1})
            waiting.set()
            release.wait(5)
        def worker():
            with lock.open('a') as fd:
                fcntl.flock(fd, fcntl.LOCK_EX)
                with self.assertRaisesRegex(ValueError, 'reconciliation'):
                    op.validate_container(self.source, self.image, 'held')
            finished.set()
        with patch.object(op, 'run', side_effect=daemon), patch.object(signal, 'sigwait', operator):
            thread = Thread(target=worker)
            thread.start()
            try:
                self.assertTrue(waiting.wait(3))
                with lock.open('a') as other:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                release.set()
                thread.join(4)
            self.assertTrue(finished.is_set())

    def test_build_scope_survives_uncertain_network_teardown(self):
        import fcntl
        import signal
        from threading import Event, Thread
        admission = self.source.parent / 'admission'
        waiting, signal_received, done = Event(), Event(), Event()
        sequence = []
        def command(*args, **kwargs):
            if args[1] == 'heavy':
                self.assertIsNone(kwargs['timeout'])
                with admission.open('a') as fd:
                    fcntl.flock(fd, fcntl.LOCK_EX)
                    return op.admitted_build(*args[7:])
            if args[1] == 'build':
                self.assertIsNone(kwargs['timeout'])
                sequence.append('builder ended')
            if args[1:3] == ('network', 'rm'):
                sequence.append('remove')
                raise TimeoutError()
            return ''
        def reconcile(signals):
            waiting.set()
            signal_received.wait(5)
        def build():
            with self.assertRaises(TimeoutError):
                op.build('demo',self.source,self.image,self.key,'example')
            done.set()
        with patch.dict(op.os.environ, BF_HEAVY_SLICE='example'), patch.object(
                op,'run',side_effect=command), patch.object(signal,'sigwait',reconcile):
            thread = Thread(target=build)
            thread.start()
            try:
                self.assertTrue(waiting.wait(3))
                self.assertEqual(sequence, ['builder ended','remove'])
                with admission.open('a') as competitor:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(competitor,fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                signal_received.set()
                thread.join(4)
            self.assertTrue(done.is_set())

    def test_late_network_allocation(self):
        import fcntl
        import signal
        lock = self.source.parent / 'slot'
        events = []
        def command(*args, **kwargs):
            if args[1] == 'netcreate':
                self.assertIsNone(kwargs['timeout'])
                raise TimeoutError()
            self.assertEqual(args[:3], ('docker','network','ls'))
            return 'late' if len(events) == 1 else 'other'
        def inspect(signals):
            with lock.open('a') as second:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(second,fcntl.LOCK_EX | fcntl.LOCK_NB)
            events.append('signal')
        with patch.object(op,'run',side_effect=command), patch.object(signal,'sigwait',inspect), lock.open('a') as fd:
            fcntl.flock(fd,fcntl.LOCK_EX)
            with self.assertRaises(TimeoutError):
                op.admitted_build('demo', self.source, self.image, self.key, 'late')
            self.assertEqual(len(events), 2)

    def test_disconnected_journal_cannot_release_admission(self):
        import fcntl
        import signal
        lock = self.source.parent / 'slot'
        def confirm(signals):
            with lock.open('a') as other:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for wait in (op.reconcile_network, op.reconcile_container):
            with lock.open('a') as slot, patch.object(op.sys,'stderr') as log, patch.object(
                    op,'run',side_effect=['busy','']) as inspect, patch.object(
                    signal,'sigwait',side_effect=confirm) as approval:
                fcntl.flock(slot,fcntl.LOCK_EX)
                log.flush.side_effect = BrokenPipeError()
                wait('busy')
                self.assertEqual((log.flush.call_count,approval.call_count,inspect.call_count),(2,2,2))
