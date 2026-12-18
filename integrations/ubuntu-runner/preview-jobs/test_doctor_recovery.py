import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from doctor_delivery import handoff_health
from doctor_receipt import capture
from doctor_recovery import bind, recover
from events import consume

LOG = (b'ok    example          project.env is assignments only; suites: Unit Feature:SaveTest; db connection: mysql\n'
       b'ok    bf-selftest: 123 passed, 0 failed\ndoctor: all checks passed\n')


class Recovery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for name in ('inbox', 'jobs'):
            (self.root / name).mkdir(mode=0o700)
        self.p = dict(kind='doctor-health-v1', approval='a'*64, manifest='b'*64, candidate='c'*40,
                      company=str(uuid4()), issue=str(uuid4()), assignee=str(uuid4()), version=31,
                      project='example', selector='Feature:SaveTest', host='build-1')
        self.folder = self.root / self.p['approval']
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.calls = self.posts = 0
        self.saved = set()
        self.disconnect = False

    def start(self, log=LOG, code=0):
        def run(stream):
            self.calls += 1
            stream.write(log)
            return code
        capture(self.root, self.p['approval'], self.p['manifest'], lambda: self.p['manifest'],
                run, binding=bind(self.p))

    def read(self, p):
        return recover(self.root, p, lambda: self.p['manifest'])

    def has(self, issue, digest):
        return (issue, digest) in self.saved

    def upload(self, issue, filename, data):
        self.posts += 1
        self.assertNotIn(b'project.env', data)
        self.saved.add((issue, hashlib.sha256(data).hexdigest()))
        if self.disconnect:
            raise TimeoutError()

    def event(self):
        raw = json.dumps(self.p).encode()
        path = self.root / 'inbox' / hashlib.sha256(raw).hexdigest()
        path.touch(mode=0o600)
        path.write_bytes(raw)
        return consume(self.root, lambda p: handoff_health(p, self.db, self, self.read))

    def test_link_interruption_after_exit_and_duplicate_event(self):
        with patch('doctor_receipt.os.link', side_effect=InterruptedError):
            with self.assertRaises(InterruptedError):
                self.start()
        self.assertFalse(self.event())
        self.assertFalse(self.event())
        with self.assertRaises(FileExistsError):
            self.start()
        self.assertEqual((self.calls, self.posts), (1, 1))

    def test_lost_post_reply_only_reads_back(self):
        self.start()
        self.disconnect = True
        self.assertTrue(self.event())
        self.assertEqual(self.posts, 1)
        handoff_health(self.p, self.db, self, self.read)
        self.saved.clear()
        with self.assertRaises(ValueError):
            handoff_health(self.p, self.db, self, self.read)
        self.assertEqual(self.posts, 1)

    def test_changed_binding_drift_and_missing_receipt(self):
        self.start()
        for key, value in [('version', 32), ('candidate', 'd'*40), ('issue', str(uuid4())),
                           ('company', str(uuid4())), ('project', 'other'), ('host', 'other'),
                           ('selector', 'Feature:OtherTest'), ('assignee', str(uuid4())), ('approval', '../bad')]:
            with self.assertRaises(ValueError):
                self.read(dict(self.p, **{key: value}))
        with self.assertRaises(ValueError):
            recover(self.root, self.p, lambda: 'd'*64)
        (self.folder / 'process.json').unlink()
        self.assertTrue(self.event())
        self.assertEqual(self.posts, 0)

    def test_adverse_log(self):
        self.start(b'WARN  unhealthy\n'+LOG)
        self.assertTrue(self.event())
        self.assertEqual(self.posts, 0)

    def test_bad_filter(self):
        self.start(LOG.replace(b'SaveTest', b'SaveTestOther'))
        self.assertTrue(self.event())
        self.assertEqual(self.posts, 0)

    def test_exit_nonzero(self):
        self.start(code=1)
        self.assertTrue(self.event())
        self.assertEqual(self.posts, 0)

    def test_tampering(self):
        self.start()
        (self.folder / 'doctor.log').write_bytes(b'changed\n'+LOG)
        with self.assertRaises(ValueError):
            self.read(self.p)
        (self.folder / 'doctor.log').unlink()
        (self.folder / 'doctor.log').symlink_to('claim.json')
        with self.assertRaises(ValueError):
            self.read(self.p)

    def test_supervisor_exit_hook(self):
        from doctor_delivery import on_termination
        self.start()
        key = on_termination(self.root, self.p)
        self.assertEqual(on_termination(self.root, self.p), key)
        self.assertFalse(consume(self.root, lambda p: handoff_health(p, self.db, self, self.read)))
        self.assertTrue((self.root / 'jobs' / key / 'verified').is_file())
        self.assertEqual(on_termination(self.root, self.p), key)
        self.assertFalse(list((self.root / 'inbox').iterdir()))
        self.assertEqual((self.calls, self.posts), (1, 1))

    def test_conflict_and_unbound_claim(self):
        self.start()
        terminal = self.folder / 'terminal.json'
        self.assertEqual(terminal.stat().st_nlink, 2)
        self.assertEqual(self.read(self.p)['exitCode'], 0)
        terminal.unlink()
        terminal.touch(mode=0o600)
        terminal.write_bytes(b'{}')
        with self.assertRaisesRegex(ValueError, 'conflicting receipt'):
            self.read(self.p)
        terminal.unlink()
        path = self.folder / 'claim.json'
        data = json.loads(path.read_bytes())
        del data['binding']
        path.write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, 'wrong claim'):
            self.read(self.p)

    def test_encoding(self):
        self.start(b'\xff\n'+LOG)
        with self.assertRaises(UnicodeDecodeError):
            self.read(self.p)

    def test_reader_integrity(self):
        from doctor_delivery import READER
        base = self.root / 'operator'
        base.mkdir(mode=0o700)
        # Replace the root boundary only for this non-privileged subprocess.
        code = READER.replace("'/opt/paperclip/doctor'", repr(str(base))).replace(
            '(base,*base.parents)', '(base,)').replace('st.st_uid or', 'st.st_uid!=os.geteuid() or')
        source = base / 'doctor_recovery.py'
        source.write_text('def operator_read(p): return p')
        digest = hashlib.sha256(source.read_bytes()).hexdigest()

        def run(pin):
            return subprocess.run([sys.executable, '-IB', '-c', code], capture_output=True,
                                  input=json.dumps([{}, {source.name: pin}]).encode(), timeout=5)

        self.assertEqual(run(digest).stdout, b'{}\n')
        self.assertIn(b'reader mismatch', run('0'*64).stderr)
        (base / '__pycache__').mkdir()
        self.assertIn(b'unexpected bytecode', run(digest).stderr)
        base.chmod(0o777)
        self.assertIn(b'unsafe directory', run(digest).stderr)

    def test_real_dispatch_with_stub_transport(self):
        from handoff import handoff
        from doctor_delivery import READER
        self.start()
        helper = self.root / 'helper.py'
        helper.write_text('# fixture')
        self.p.update(helper=str(helper), helper_sha256=hashlib.sha256(helper.read_bytes()).hexdigest())
        with patch('handoff.Paperclip', return_value=self), patch('subprocess.check_output') as remote:
            for error in (subprocess.CalledProcessError(1, 'incus'), subprocess.TimeoutExpired('incus', 30)):
                remote.side_effect = error
                with self.assertRaises(type(error)):
                    handoff(self.p, self.db)
                self.assertEqual(self.posts, 0)
            remote.side_effect = None
            remote.return_value = json.dumps(self.read(self.p)).encode()
            handoff(self.p, self.db)
            self.assertEqual(remote.call_args.args[0], ['/usr/bin/incus', 'exec', 'build-1',
                             '--', '/usr/bin/python3', '-IB', '-c', READER])
            scope, hashes = json.loads(remote.call_args.kwargs['input'])
            self.assertEqual(bind(scope), bind(self.p))
            self.assertNotIn('helper', scope)
            self.assertEqual(set(hashes), {'doctor_receipt.py', 'doctor_recovery.py', 'admission.py'})
            self.assertEqual(self.posts, 1)

    def test_scope_and_creation(self):
        from doctor_receipt import operator_capture
        from doctor_delivery import fetch
        with patch('os.geteuid', return_value=0), patch('doctor_receipt.capture') as execute:
            with self.assertRaisesRegex(ValueError, 'scope mismatch'):
                operator_capture('f'*64, self.p['manifest'], target=self.p)
            execute.assert_not_called()
        with self.assertRaises(ValueError):
            fetch(dict(self.p, host='--help'))
        self.start(b'Error hidden\n' + LOG)
        self.assertEqual((self.folder / 'doctor.log').stat().st_mode & 0o777, 0o600)
        with self.assertRaisesRegex(ValueError, 'adverse finding'):
            self.read(self.p)

    def test_new_terminal_evidence_recovers_held_read_only_once(self):
        from doctor_delivery import on_termination, on_result_available
        original = on_termination(self.root, self.p)
        send = lambda p: handoff_health(p, self.db, self, self.read)
        self.assertTrue(consume(self.root, send))
        with self.assertRaises(FileNotFoundError):
            on_result_available(self.root, self.p, self.read)
        self.assertFalse(list((self.root / 'inbox').iterdir()))
        self.start(b'== host invariants ==\nnote  no swap\ntest databases present: 0\n'
                   b'disk /: 42% used, 128G free\n'+LOG)
        key = on_result_available(self.root, self.p, self.read)
        self.assertFalse(consume(self.root, send))
        self.assertTrue((self.root / 'jobs' / original / 'hold').exists())
        self.assertTrue((self.root / 'jobs' / key / 'verified').exists())
        self.assertEqual(on_result_available(self.root, self.p, self.read), key)
        self.assertFalse(list((self.root / 'inbox').iterdir()))
        self.assertEqual((self.calls, self.posts), (1, 1))

    def test_umask_022_lost_transport_then_verified_readback(self):
        import os
        from doctor_delivery import on_termination, on_result_available
        self.start()
        old = os.umask(0o022)
        try:
            key = on_termination(self.root, self.p)
            with patch('subprocess.check_output', side_effect=subprocess.TimeoutExpired('incus', 30)):
                self.assertTrue(consume(self.root, lambda p: handoff_health(p, self.db, self)))
            job = self.root / 'jobs' / key
            self.assertEqual((job / 'hold').read_text(), 'TimeoutExpired')
            for label in ('profile', 'hold'):
                self.assertEqual((job / label).stat().st_mode & 0o777, 0o600)
            verified = on_result_available(self.root, self.p, self.read)
            self.assertFalse(consume(self.root, lambda p: handoff_health(p, self.db, self, self.read)))
            self.assertTrue((self.root / 'jobs' / verified / 'verified').exists())
            self.assertEqual((self.calls, self.posts), (1, 1))
        finally:
            os.umask(old)
