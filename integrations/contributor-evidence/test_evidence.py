import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import chain
import validate


class Evidence(unittest.TestCase):
    def setUp(self):
        self.head = 'a'*40
        self.base = 'b'*40
        self.scope = dict(repository='example/demo', issue='issue', worker='engineer',
                          reviewer='lead', reviewProvider='anthropic')
        self.packet = dict(scope=self.scope, changes=[dict(timestamp=12, parents=[self.base], sha=self.head)],
                           base=self.base, head=self.head, diff='d'*64, files=['README'], editDigest='e'*64)
        self.run = dict(start_at=10, end_at=14, agent_id='engineer', status='succeeded',
                        provider='openai', model='example', session='same', issue_id='issue',
                        id='run', handoffs=[dict(sha=self.head, time=13, id='handoff')])
        self.db = dict(windows=[self.run], branch='task', decisionRun='decision',
                       url='https://github.com/example/demo.git', cwd='/work',
                       answer=' '.join([self.base,self.head,self.packet['diff']]))
        self.log = [(self.head,12)]

    def result(self):
        return validate.attribute(self.packet,self.db,self.log)

    def test_only_evidence(self):
        result = self.result()
        self.assertFalse(result['approval'])
        self.assertEqual(result['authors'][0]['session'], 'same')

    def test_run_ambiguity(self):
        self.db['windows'].append(dict(self.run, agent_id='other', start_at=12.2))
        with self.assertRaises(ValueError):
            self.result()

    def test_missing_or_mismatched_run(self):
        for key in ('handoffs','agent_id','session','issue_id','provider','status','model'):
            with self.subTest(key=key), patch.dict(self.run, {key:None}), self.assertRaises(ValueError):
                self.result()

    def test_changed_head_or_reviewer(self):
        for item, key, value in [(self.db,'answer','other'),(self.db,'url','other'),
                                 (self.scope,'reviewProvider','openai'),(self.scope,'reviewer','engineer')]:
            with patch.dict(item, {key:value}), self.assertRaises(ValueError):
                self.result()

    def test_reflog_required(self):
        self.log.clear()
        with self.assertRaises(ValueError):
            self.result()

    def test_job_scope(self):
        record = dict(run=dict(id=5,actor='a',head_sha=self.base,event='push',
                               status='completed',conclusion='failure'),
                      jobs=[dict(id=6,name='sync',head_sha=self.base,status='completed',
                                 started_at='1970-01-01T00:00:10+00:00',
                                 completed_at='1970-01-01T00:00:13+00:00')])
        with self.assertRaises(ValueError):
            chain.sync_job(record,self.head,self.base,12,1)
        record.update(updateJob=6,updateLine='- #1 updated')
        self.assertEqual(chain.sync_job(record,self.head,self.base,12,1)['binding'],'update-log')
        with self.assertRaises(ValueError):
            chain.sync_job(record,self.head,self.base,14,1)

    def test_duplicate_is_read_only(self):
        with TemporaryDirectory() as tmp, patch.object(validate,'facts',return_value=self.db) as read, \
             patch.object(validate,'history',return_value=self.log):
            root = Path(tmp)
            (root/'results').mkdir()
            raw = json.dumps(self.packet).encode()
            source = root/(hashlib.sha256(raw).hexdigest()+'.json')
            source.write_bytes(raw)
            validate.process(root,source)
            validate.process(root,source)
            read.assert_called_once()
            self.assertEqual(json.loads((root/'results'/source.name).read_bytes())['status'],'corroborated')

    def test_conflict_edit_cannot_pass_as_bot_merge(self):
        with TemporaryDirectory() as tmp:
            import subprocess
            def git(*args, data=None):
                return subprocess.check_output(['git','-C',tmp,'-c','user.name=test',
                    '-c','user.email=test@example.org',*args],input=data).decode().strip()
            git('init','--bare','-q')
            git('remote','add','origin',self.db['url'])
            def commit(data,*parents):
                blob=git('hash-object','-w','--stdin',data=data)
                tree=git('mktree',data=f'100644 blob {blob}\tfile\n'.encode())
                return git('commit-tree',tree,'-m','fixture',*[arg for p in parents for arg in ['-p',p]])
            fork=commit(b'a')
            work=commit(b'b',fork)
            prod=commit(b'a',fork)
            head=commit(b'manual edit',work,prod)
            raw=subprocess.check_output(['git','-C',tmp,'diff','--no-renames','--full-index','--binary',prod,head])
            packet=dict(self.packet,base=prod,head=head,fork=fork,diff=hashlib.sha256(raw).hexdigest(),
                        commits=[dict(sha=work,parents=[fork]),dict(sha=head,parents=[work,prod],
                                 account='github-actions[bot]',verified=True)])
            with self.assertRaisesRegex(ValueError,'unverified automation'):
                chain.compile_packet(tmp,packet)
