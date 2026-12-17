import hashlib
import sqlite3
import tempfile
from pathlib import Path
import unittest
from evidence import deliver,validate
from snapshot import snapshot,cache_key,DUMP,PreviewMysql,UNSUPPORTED

class Template:
    state=None
    def identity(self):
        return self.state
    def execute(self,command,data=b''):
        if command==DUMP:
            return b'private seed'
        if data==b'private seed':
            self.state=[22,'a'*64]

class Store:
    calls=0
    saved=False
    def has(self,issue,digest):
        return self.saved
    def upload(self,*args):
        self.calls+=1

class Tests(unittest.TestCase):
    def test_isolated_template(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            key=cache_key('demo','d'*40,'e'*64,'sha256:'+'a'*64)
            db=Template()
            self.assertEqual(snapshot(root,key,db,capture=False),'cold')
            db.state=[22,'a'*64]
            snapshot(root,key,db,capture=True)
            self.assertEqual(snapshot(root,'other',db,capture=False),'cold')
            with self.assertRaisesRegex(ValueError,'not empty'):
                snapshot(root,key,db,capture=False)
            target=Template()
            self.assertEqual(snapshot(root,key,target,capture=False),'restored')
            self.assertEqual(db.state,target.state)
            with (root/'template').open('ab') as f:
                f.write(b'x')
            with self.assertRaisesRegex(ValueError,'corrupt'):
                snapshot(root,key,Template(),capture=False)

    def test_lost_reply_does_not_post_twice(self):
        store=Store()
        ledger=sqlite3.connect(':memory:')
        for error in ['missing attachment','unconfirmed upload']:
            with self.assertRaisesRegex(ValueError,error):
                deliver({'ar-375.png':b'image'},'issue',store,ledger)
        store.saved=True
        deliver({'ar-375.png':b'image'},'issue',store,ledger)
        self.assertEqual(store.calls,1)
        ledger.close()

    def test_scope_and_scans(self):
        policy=dict(app='a',project='demo',actor='qa',preview='p',runner_sha256='r',runner='b',cases=['ar-375'],
                    status=429,error='limited',endpoint='/chat')
        meta=dict(COMMIT='a',PROJECT='demo',STARTED_BY='qa',PHASE='down-by-qa',EXIT='0',ENDED_UTC='now',AI_FAKE='429')
        cap=dict(schema='bf-preview.ai-error-capture.v2',preview='p',run='capture',app_commit='a',browser_exit=0,exit=0,
                 fake_chat_requests_before=0,fake_chat_requests_after=1,runner=dict(sha256='r',installed=[dict(commit='b')]),
                 lang='ar',width=375,fake_status=429)
        safe=dict(provider_name_present=False,canary_present=False)
        receipt=dict(schema='bf-preview.ai-error-receipt.v1',ok=True,failures=[],builder_status=200,
                     request=dict(method='POST',path='/chat'),lang='ar',width=375,fake_status=429,
                     response=dict(status=429,error_code='limited',retry_after_present=False,**safe),
                     page=dict(alert_matches=True,html_dir='rtl',**safe))
        import struct,zlib
        def chunk(tag,body):
            return struct.pack('>I',len(body))+tag+body+struct.pack('>I',zlib.crc32(tag+body))
        png=b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',375,1,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(bytes(1126)))+chunk(b'IEND',b'')
        def read():
            return validate(meta,cap,receipt,png,policy,'capture','ar-375')
        self.assertEqual(read()['direction'],'rtl')
        for part,key,value in [(cap,'exit',1),(meta,'COMMIT','x'),(receipt['page'],'canary_present',True),
                               (meta,'PHASE','starting'),(cap,'fake_chat_requests_after',0)]:
            old=part[key]
            part[key]=value
            with self.assertRaises(ValueError):
                read()
            part[key]=old

        policy['png_sha256']={'ar-375':'wrong'}
        with self.assertRaisesRegex(ValueError,'unexpected screenshot'):
            read()
        png=png[:-1]
        with self.assertRaisesRegex(ValueError,'incomplete png'):
            read()

    def test_reject_trigger_or_view_before_copy(self):
        class Unsupported(PreviewMysql):
            def execute(self,cmd,data):
                if data==UNSUPPORTED:
                    return b'1'
                return b'22'
        for capture in [True,False]:
            with tempfile.TemporaryDirectory() as d:
                if not capture:
                    db=Template()
                    db.state=[22,'a'*64]
                    snapshot(Path(d),'key',db,capture=True)
                with self.assertRaisesRegex(ValueError,'unsupported template'):
                    snapshot(Path(d),'key',Unsupported('bfprev-job-mysql'),capture=capture)

class RestoreComparison(unittest.TestCase):
    def test_implicit_charset_only(self):
        from snapshot import restored_matches
        for kind in (b"enum('pending','done')", b'char(8)', b'varchar(80)', b'mediumtext'):
            original = b"CREATE TABLE `a` (\n  `v` "+kind+b" COLLATE utf8mb4_unicode_ci DEFAULT NULL\n) ENGINE=InnoDB;\nINSERT INTO `a` VALUES ('x');"
            new = original.replace(b' COLLATE',b' CHARACTER SET utf8mb4 COLLATE')
            self.assertTrue(restored_matches(original,new))
            for bad in [new.replace(b'utf8mb4_unicode_ci',b'utf8mb4_bin'),new.replace(b"'x'",b"'y'"),
                        new.replace(b' DEFAULT NULL',b' NOT NULL'),new+b'\n',new.replace(b'SET utf8mb4',b'SET latin1')]:
                self.assertFalse(restored_matches(original,bad))
            self.assertFalse(restored_matches(original.split(b'\n')[1],new.split(b'\n')[1]))

    def test_only_handoff_after_teardown(self):
        from evidence import wait_for_teardown
        from unittest.mock import patch
        trusted = patch("evidence.artifact", side_effect=lambda d,f,n: (d/f).read_bytes())
        trusted.start()
        self.addCleanup(trusted.stop)
        with tempfile.TemporaryDirectory() as root:
            base = Path(root)
            profile = dict(actor='qa', wait_seconds=10)
            meta = base/'preview.meta'
            meta.write_text('PHASE=ready\nEXIT=0\n')
            waits=[]
            def advance(delay):
                waits.append(delay)
                meta.write_text('PHASE=down-by-qa\nEXIT=0\nENDED_UTC=now\n')
            wait_for_teardown(base,profile,advance)
            self.assertEqual(waits,[5])
            meta.write_text('PHASE=failed\nEXIT=65\n')
            with self.assertRaisesRegex(ValueError,'failed'):
                wait_for_teardown(base,profile,advance)
            self.assertEqual(waits,[5])
