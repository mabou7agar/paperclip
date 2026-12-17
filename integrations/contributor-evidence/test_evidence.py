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
        self.scope = dict(repository='example/demo', issue='issue', worker='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
                          reviewer='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', reviewProvider='anthropic')
        self.packet = dict(scope=self.scope, changes=[dict(timestamp=12, parents=[self.base], sha=self.head)],
                           base=self.base, head=self.head, diff='d'*64, files=['README'], editDigest='e'*64)
        self.run = dict(start_at=10, end_at=14, agent_id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', status='succeeded',
                        provider='openai', model='example', session='same', issue_id='issue',
                        id='run', handoffs=[dict(sha=self.head, time=13, id='handoff')])
        self.db = dict(windows=[self.run], branch='task', decisionRun='decision',
                       url='https://github.com/example/demo.git', cwd='/work',
                       answer=' '.join([self.base,self.head,self.packet['diff']]))
        self.log = [(self.base,self.head,12)]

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
                                 (self.scope,'reviewProvider','openai'),(self.scope,'reviewer','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')]:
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
        record['run'].update(workflow_id=44,path='legacy.yml')
        record.update(legacyWorkflow=dict(id=44,path='legacy.yml',revision=self.base))
        record.update(updateJob=6,updateLine='- #1 updated')
        self.assertEqual(chain.sync_job(record,self.head,self.base,12,1)['binding'],'update-log')
        with self.assertRaises(ValueError):
            chain.sync_job(record,self.head,self.base,14,1)

        record['jobs'].append(dict(name='verify (1, wrong, abc)',head_sha=self.base))
        with self.assertRaisesRegex(ValueError,'conflicting'):
            chain.sync_job(record,self.head,self.base,12,1)

    def test_mentions(self):
        self.db['answer'] = 'Rejected '+self.db['answer']
        self.assertEqual(self.result()['decisionCheck'],'mentions-only')
        self.assertFalse(self.result()['approval'])
        self.db['answer'] += 'a'
        with self.assertRaises(ValueError):
            self.result()

    def test_identity(self):
        self.scope['reviewer']=self.scope['worker'].upper()
        with self.assertRaises(ValueError):
            self.result()

    def test_reader(self):
        import subprocess,sys
        with TemporaryDirectory() as tmp:
            root=Path(tmp).resolve()
            work=root/'.paperclip/worktrees/test'
            meta=root/'.git/worktrees/test'
            work.mkdir(parents=True)
            (meta/'logs').mkdir(parents=True)
            (work/'.git').write_text('gitdir: '+str(meta))
            (meta/'gitdir').write_text(str(work/'.git'))
            (root/'.git/config').write_text('[core]\n fsmonitor = !touch '+str(root/'called'))
            log=meta/'logs/HEAD'
            log.write_text(self.base+' '+self.head+' user <a> 12 +0000\tmsg\n')
            cmd=[sys.executable,'-ISB','-c',validate.READER,str(work)]
            self.assertEqual(subprocess.check_output(cmd,env={'PATH':''}).decode(),self.base+' '+self.head+' 12\n')
            self.assertFalse((root/'called').exists())
            def move(old,new,ts):
                return f'{old} {new} user <a> {ts} +0000\n'
            x='1'*40
            second='c'*40
            first=log.read_text()
            last=move(self.head,second,13)
            self.packet['changes'].append(dict(sha=second,parents=[self.head],timestamp=13))
            self.packet['head']=second
            self.db['answer']+=' '+second
            self.run['handoffs'].append(dict(sha=second,time=13,id='next'))
            log.write_text(first+move(self.head,x,12)+move(x,self.head,12)+last)
            self.log=validate.parse_history(subprocess.check_output(cmd,text=True))
            with self.assertRaisesRegex(ValueError,'parent transition'):
                self.result()
            log.write_text(first+'invalid record\n'+last)
            self.assertNotEqual(subprocess.run(cmd,capture_output=True).returncode,0)
            for broken in (first+'\n'+last,first+last.rstrip('\n'),first+last+'\n',first+'\x00'+last):
                log.write_text(broken)
                with self.assertRaises(subprocess.CalledProcessError):
                    validate.parse_history(subprocess.check_output(cmd,stderr=subprocess.PIPE,text=True))
            log.write_text(first+last)
            self.log=validate.parse_history(subprocess.check_output(cmd,text=True))
            self.assertEqual(len(self.result()['authors']),2)
            log.unlink()
            log.symlink_to(work/'.git')
            self.assertNotEqual(subprocess.run(cmd,capture_output=True).returncode,0)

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

            with patch.object(chain,'verified_bot',return_value=True),patch.object(chain,'sync_job',return_value={}):
                packet.update(workflows={head:{}},scope=dict(self.scope,pr=1))
                with self.assertRaisesRegex(ValueError,'non-deterministic'):
                    chain.compile_packet(tmp,packet)
                exact=commit(b'b',work,prod)
                packet.update(head=exact,workflows={exact:{}},diff=hashlib.sha256(subprocess.check_output(
                    ['git','-C',tmp,'diff','--no-renames','--full-index','--binary',prod,exact])).hexdigest())
                packet['commits'][1]['sha']=exact
                self.assertEqual(chain.compile_packet(tmp,packet)['head'],exact)

    def test_parent_chain(self):
        self.log=[('1'*40,self.head,12)]
        with self.assertRaisesRegex(ValueError,'parent transition'):
            self.result()
        second='c'*40
        self.packet['changes'].append(dict(sha=second,parents=[self.head],timestamp=13))
        self.packet['head']=second
        self.db['answer']+=' '+second
        self.run['handoffs'].append(dict(sha=second,time=13,id='next'))
        self.log=[(self.head,second,13),(self.base,self.head,12)]
        with self.assertRaisesRegex(ValueError,'discontinuous'):
            self.result()
        self.log.reverse()
        self.assertEqual(len(self.result()['authors']),2)
        self.log.append(self.log[0])
        with self.assertRaisesRegex(ValueError,'parent transition'):
            self.result()
