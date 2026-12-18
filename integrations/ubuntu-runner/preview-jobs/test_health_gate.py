import hashlib
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from uuid import uuid4

from health_gate import handle
from health_preflight import check_tree
from doctor_recovery import check_log


class Policy(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        for name in ('health','health/claims','events','events/jobs','events/inbox'):
            (self.root/name).mkdir(mode=0o700)
        self.p = dict(company=str(uuid4()), issue=str(uuid4()), version=5, assignee=str(uuid4()),
                      approval='1'*64, project='example', host='test-1', manifest='a'*64,
                      candidate='b'*40, selector='Feature:UnitTest', kind='doctor-health-v1',
                      installation='verified', terminal='missing', previousStopped=True,
                      holds=[], attempts=0, observed=100, installationReceipt='c'*40)
        self.config = dict(company=self.p['company'], host=self.p['host'], enabled=True,
                           helper='dummy', helper_sha256='d'*64)
        self.issue = dict(companyId=self.p['company'], id=self.p['issue'], statusVersion=5,
                          status='in_progress',assigneeAgentId=self.p['assignee'])
        self.calls = 0

    def launch(self,p):
        self.calls += 1
        return dict(approval=p['approval'],before=p['manifest'],after=p['manifest'],verdict='pass')

    def invoke(self, **kw):
        return handle(dict(self.p, **kw),self.config,self.issue,self.root/'health',self.launch,120)

    def test_same_installation_claim(self):
        key=self.invoke()
        self.assertTrue((self.root/'events/inbox'/key).is_file())
        self.assertEqual(self.invoke(approval='3'*64), 'already-claimed')
        self.assertEqual(self.calls,1)

    def test_holds(self):
        for kw in (dict(terminal='pass'),dict(terminal='failure'),dict(previousStopped=False),
                   dict(attempts=1),dict(holds=['review']),dict(version=6),dict(host='other'),
                   dict(observed=-4000),dict(assignee=str(uuid4()))):
            with self.assertRaises(ValueError):
                self.invoke(**kw)
        self.assertEqual(self.calls,0)

    def test_uncertain_launch(self):
        def lost(p):
            raise TimeoutError()
        self.launch = lost
        with self.assertRaises(TimeoutError):
            self.invoke()
        self.assertEqual(self.invoke(), 'already-claimed')
        self.assertFalse(list((self.root/'events/inbox').iterdir()))

    def test_manifest(self):
        lines=[]
        for name in ('projects/example/project.env','tools/bf','tools/bf-selftest','tools/bf-access'):
            file=self.root/name
            file.parent.mkdir(parents=True,exist_ok=True)
            data=b'# Feature:UnitTest\nBF_TEST_SUITES="Unit Feature:UnitTest"\n'
            file.write_bytes(data)
            lines.append(name+'\t'+hashlib.sha1(b'blob %d\0'%len(data)+data).hexdigest())
        (self.root/'state').mkdir()
        manifest='\n'.join(lines).encode()
        (self.root/'state/deployed.manifest').write_bytes(manifest)
        self.p['manifest']=hashlib.sha256(manifest).hexdigest()
        check_tree(self.root,self.p)
        file.write_bytes(b'changed')
        with self.assertRaises(ValueError):
            check_tree(self.root,self.p)

    def test_installed_output_shape(self):
        log=b"""heavy slots: 2 configured, 0 in use
  slot 1  free
light slots (filtered runs only, 2g each): 1 configured
  light 1  free
queue: empty
authorized agent keys:
        IDENTITY       ADDED      FINGERPRINT    TYPE
        example        2026-11-05 SHA256:abc ssh-ed25519
test runs recorded: 8 (last: synthetic)
ok    example   project.env is assignments only; suites: Unit Feature:UnitTest; db connection: mysql
ok    bf-selftest: 20 passed, 0 failed
doctor: all checks passed
"""
        check_log(log,'example','Feature:UnitTest')
        for line in (b'WARN  failure',b'queue: busy',b'FAIL  test'):
            with self.assertRaises(ValueError):
                check_log(log.replace(b'queue: empty',line),'example','Feature:UnitTest')

    def test_release_to_terminal(self):
        import json
        import time
        from types import SimpleNamespace
        from unittest.mock import patch
        import health_gate as gate
        from events import consume
        for folder in ('inbox','jobs'):
            (self.root/'health'/folder).mkdir(mode=0o700)
        helper=self.root/'helper'
        helper.write_bytes(b'dummy')
        helper.chmod(0o400)
        self.config.update(helper=str(helper),helper_sha256=hashlib.sha256(b'dummy').hexdigest())
        policy=self.root/'health/policy.json'
        policy.write_text(json.dumps(self.config))
        policy.chmod(0o600)
        doc=dict(body=' '.join(self.p[k] for k in ('candidate','manifest','installationReceipt')),
                 latestRevisionId=str(uuid4()))
        def read(path):
            return doc if '/documents/' in path else self.issue
        with patch.object(gate,'ROOT',self.root),patch.object(gate,'launch',self.launch), \
             patch('runpy.run_path',return_value={'native':SimpleNamespace(read=read)}):
            def signal(verdict):
                return gate.installation_finished(self.p,self.p['installationReceipt'],doc,
                    stopped=True,verdict=verdict,holds=[],attempts=0,observed=int(time.time()))
            for verdict in ('failed','pass','unknown'):
                self.assertIsNone(signal(verdict))
            key=signal('missing')
            self.assertFalse(consume(self.root/'health',gate.process))
            self.assertTrue((self.root/'health/jobs'/key/'verified').exists())
            signal('missing')
            self.assertFalse(list((self.root/'health/inbox').iterdir()))
            self.assertEqual(self.calls,1)

    def test_nonlogin_environment(self):
        import subprocess
        from unittest.mock import patch
        import doctor_receipt
        # Inspect only the required shell expansions. Do not launch a doctor.
        def capture(root, approval, expected, digest, run, **kwargs):
            return run(None)
        original = subprocess.run
        def inspect(args, **kwargs):
            self.assertEqual(args, ['/srv/buildfarm/tools/bf','doctor'])
            env = kwargs['env']
            self.assertNotIn('SSH_AUTH_SOCK', env)
            self.assertEqual(os.listdir(env['HOME']), [])
            return original(['/bin/bash','-uc',
                'test "${SSH_CLIENT%% *}" = local-health && test -n "${BF_SSH_KEY:-$HOME/.ssh/test}"'],
                env=env, check=True)
        with patch('os.geteuid',return_value=0), patch('doctor_receipt.capture',capture), \
             patch('subprocess.run',inspect):
            self.assertEqual(doctor_receipt.operator_capture('a'*64,'b'*64),0)

    def test_capacity_locks(self):
        from contextlib import ExitStack
        import fcntl
        from health_preflight import idle_locks
        slots=self.root/'state/slots'
        slots.mkdir(parents=True)
        for path in (self.root/'previews', slots/'queue', slots/'exclusive'):
            path.mkdir()
        for file in ('deploy.gate','deploy.lock','slots/queue.lock','slots/exclusive.lock',
                     'slots/1.lock','slots/light1.lock'):
            (self.root/'state'/file).touch()
        with (slots/'light1.lock').open('rb') as active:
            fcntl.flock(active,fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                idle_locks(self.root)
        (slots/'1.reserved').touch()
        with self.assertRaises(ValueError):
            idle_locks(self.root)
        (slots/'1.reserved').unlink()
        for lock in idle_locks(self.root):
            lock.close()

    def test_queue_and_refusal(self):
        from health_gate import installation_finished
        self.assertIsNone(installation_finished(self.p, None, None, stopped=True,
            verdict='missing', holds=[], attempts=False, observed=100))
        def refuse(p):
            return dict(admitted=False, reason='BlockingIOError')
        with self.assertRaisesRegex(ValueError, 'preflight refused'):
            handle(self.p,self.config,self.issue,self.root/'health',refuse,800)
        self.assertTrue((self.root/'health/claims'/self.p['manifest']/'refused.json').exists())
        self.assertEqual(self.invoke(), 'already-claimed')
        self.assertEqual(self.calls,0)

    def test_system_git_configuration(self):
        from unittest.mock import patch
        import doctor_receipt
        def capture(root, approval, expected, digest, run, **kwargs):
            return run(None)
        with patch('os.geteuid',return_value=0), patch('doctor_receipt.capture',capture), \
             patch('subprocess.run') as run:
            doctor_receipt.operator_capture('a'*64,'b'*64)
            self.assertNotIn('GIT_CONFIG_NOSYSTEM',run.call_args.kwargs['env'])

    def test_corrected_gate_requires_bound_terminal_failure(self):
        from doctor_receipt import capture
        from doctor_recovery import bind
        from health_preflight import check_previous
        receipts = self.root/'receipts'
        receipts.mkdir(mode=0o700)
        p = self.p
        def fail(stream):
            stream.write(b'doctor: FAILED\n')
            return 1
        failed = capture(receipts,p['approval'],p['manifest'],lambda:p['manifest'],fail,binding=bind(p))
        target = dict(p,approval='4'*64)
        change = dict(previousApproval=p['approval'],previousReader='5'*64,reviewedReader='6'*64,
                      failedLog=failed['logSha256'],approvedFullCheck=True)
        for invalid in (None,dict(change,failedLog='0'*64),dict(change,approvedFullCheck=False),
                        dict(change,previousReader='6'*64)):
            with self.assertRaises(ValueError):
                check_previous(receipts,target,invalid,'6'*64)
        with self.assertRaises(ValueError):
            check_previous(receipts,dict(target,version=6),change,'6'*64)
        check_previous(receipts,target,change,'6'*64)
        capture(receipts,target['approval'],p['manifest'],lambda:p['manifest'],fail,binding=bind(target))
        with self.assertRaises(ValueError):
            check_previous(receipts,dict(target,approval='7'*64),change,'6'*64)
