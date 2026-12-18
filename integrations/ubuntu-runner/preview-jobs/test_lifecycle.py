import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from uuid import uuid4

from admission import admit, fingerprint
from events import consume
from publish import authorize, canonical


def uid():
    return str(uuid4())


class Lifecycle(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / 'checks'
        self.root.mkdir(mode=0o700)
        for name in ('inbox', 'jobs', 'state', 'grants'):
            (self.root / name).mkdir(mode=0o700)
        self.manifest = self.root / 'state/deployed.manifest'
        self.manifest.write_bytes(b'fixture')
        digest = hashlib.sha256(b'fixture').hexdigest()
        self.scope = ['sample', 'a'*40, 'Feature', 'DraftTest', 'qa']
        self.image = 'sha256:' + 'b'*64
        self.grant = self.root / 'grants' / fingerprint(self.scope)
        issue = uid()
        self.data = dict(kind='isolated-phpunit-v1', issued=5, expires=40, issue=issue,
                         scope=self.scope, image=self.image, manifest=digest, company=uid(),
                         prior='missing', holds=[], isolated=True, network='private',
                         author=uid(), approval=uid(), reviews={
                             role: dict(outcome='approved', commit=self.scope[1], reviewer=uid(),
                                        binding=fingerprint([self.scope, digest, self.image, issue]))
                             for role in ('security', 'lead', 'cto')})
        self.data['inputs'] = 'd'*64
        self.policy = self.root / 'policy.json'
        self.policy.write_bytes(canonical(dict(enabled=True, projects={'sample': dict(
            actors=['qa'], image=self.image, manifest=digest, company=self.data['company'],
            **{k:v['reviewer'] for k,v in self.data['reviews'].items()})})))
        self.policy.chmod(0o600)
        request = canonical(dict(project='sample', revision=self.scope[1], expected='d'*64))
        self.composer = self.root.parent / 'paperclip-composer'
        self.job = self.composer / 'jobs' / hashlib.sha256(request).hexdigest()
        self.job.mkdir(parents=True)
        (self.job / 'request').write_bytes(request)
        (self.job / 'ready.json').write_bytes(canonical(dict(project='sample', revision=self.scope[1],
                                                            imageId=self.image, inputs='d'*64, key='e'*64)))
        self.data['ready'] = hashlib.sha256((self.job / 'ready.json').read_bytes()).hexdigest()
        for item in (self.composer, self.composer / 'jobs', self.job):
            item.chmod(0o700)
        for item in self.job.iterdir():
            item.chmod(0o600)
        authorize(self.root, self.root, self.composer, self.data, lambda: 10)

    def test_revocation(self):
        self.check()
        (self.job / 'hold.json').touch()
        with self.assertRaisesRegex(ValueError, 'dependency hold'):
            self.check('claim')
        (self.job / 'hold.json').unlink()
        self.policy.write_bytes(self.policy.read_bytes().replace(b'true', b'false'))
        with self.assertRaisesRegex(ValueError, 'outside policy'):
            self.check('claim')

    def publish(self):
        self.grant.write_text(json.dumps(self.data))
        self.grant.chmod(0o600)

    def check(self, action='check', now=10):
        admit(self.root, self.root, action, self.scope, self.image, lambda: now)

    def test_duplicate_race(self):
        self.check()
        def launch(_):
            try:
                self.check('claim')
                return 1
            except ValueError:
                return 0
        with ThreadPoolExecutor(6) as workers:
            self.assertEqual(sum(workers.map(launch, range(10))), 1)
        self.data['approval'] = uid()
        self.publish()
        with self.assertRaisesRegex(ValueError, 'already claimed'):
            self.check()

    def test_drift_after_preflight(self):
        self.check()
        self.manifest.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'runner drift'):
            self.check('claim')

    def test_refusals(self):
        with self.assertRaises(ValueError):
            self.check(now=40)
        for key, value in [('prior', 'passed'), ('holds', ['stop']), ('network', 'public'),
                           ('author', self.data['reviews']['cto']['reviewer']), ('expires', 99999),
                           ('scope', ['sample', 'b'*40, 'Feature', 'DraftTest', 'qa'])]:
            old = self.data[key]
            self.data[key] = value
            self.publish()
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.check()
            self.data[key] = old
        self.data['reviews']['security']['outcome'] = 'pending'
        self.publish()
        with self.assertRaises(ValueError):
            self.check()

    def test_terminal_event_and_lost_response(self):
        calls = []
        def send(event):
            calls.append(event['preview'])
            if event['preview'] == 'lost':
                raise TimeoutError()
        for preview in ('lost', 'verified'):
            event = json.dumps(dict(preview=preview, cases=['en-375'])).encode()
            key = hashlib.sha256(event).hexdigest()
            path = self.root / 'inbox' / key
            for attempt in range(2):
                path.write_bytes(event)
                path.chmod(0o600)
                self.assertEqual(consume(self.root, send), preview == 'lost')
            marker = 'hold' if preview == 'lost' else 'verified'
            self.assertTrue((self.root / 'jobs' / key / marker).exists())
        self.assertEqual(calls, ['lost', 'verified'])

    def test_permissions_and_revocation(self):
        from publish import revoke
        ready = self.job / 'ready.json'
        ready.chmod(0o620)
        with self.assertRaisesRegex(ValueError, 'untrusted'):
            self.check()
        ready.chmod(0o600)
        revoke(self.root, self.scope, self.data['approval'])
        self.assertFalse(self.grant.exists())
        with self.assertRaisesRegex(ValueError, 'revoked'):
            authorize(self.root, self.root, self.composer, self.data, lambda: 10)
        self.assertEqual(len(list((self.root / 'revoked').iterdir())), 1)

    def test_template_policy(self):
        from hook import policy_allows
        policy = json.loads(self.policy.read_bytes())
        policy['projects']['sample']['syntheticTemplates'] = ['a'*64]
        self.policy.write_bytes(canonical(policy))
        self.assertTrue(policy_allows(self.root, 'sample', self.data['manifest'], 'a'*64))
        self.assertFalse(policy_allows(self.root, 'sample', 'changed', 'a'*64))

    def test_real_handoff_ambiguous_post(self):
        from unittest.mock import patch, Mock
        import sqlite3
        from handoff import handoff
        company = self.data['company']
        helper = self.root / 'helper'
        helper.write_bytes(b'')
        profile = dict(company=company, issue=self.data['issue'], version=1, assignee=uid(),
                       cases=['en-375'], preview='test', host='test', helper=str(helper),
                       helper_sha256=hashlib.sha256(b'').hexdigest())
        native = Mock()
        native.read.side_effect = lambda path: [] if path.endswith('/attachments') else dict(
            status='blocked', companyId=company, statusVersion=1, assigneeAgentId=profile['assignee'])
        ledger = sqlite3.connect(self.root / 'handoff.sqlite')
        self.addCleanup(ledger.close)
        with patch('handoff.runpy.run_path', return_value={'native': native}), \
             patch('handoff.subprocess.check_output', return_value=b'{"en-375.png":"YQ==","en-375.json":"Yg=="}'), \
             patch('handoff.Paperclip.upload', side_effect=TimeoutError()) as upload:
            for indent in (1, 2):
                body = json.dumps(profile, indent=indent).encode()
                event = self.root / 'inbox' / hashlib.sha256(body).hexdigest()
                event.write_bytes(body)
                event.chmod(0o600)
                self.assertTrue(consume(self.root, lambda item: handoff(item, ledger)))
            upload.assert_called_once()
