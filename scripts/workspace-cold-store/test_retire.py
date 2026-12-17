import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from retire import retire
from store import UID


@unittest.skipUnless(os.getuid()==0, 'isolated Linux root fixture')
class Retirement(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.root.chmod(0o711)
        self.src = self.root/'live'
        self.copy = self.root/'copies/snap-a'
        self.row = ['workspace', str(self.src), 'issue', 'version']
        for directory in (self.src,self.copy):
            directory.mkdir(parents=True)
            (directory/'proof').write_text('original')
            subprocess.run(['chown','-R',f'{UID}:{UID}',directory],check=True)
        (self.root/'verified-a').write_text('workspace')
        self.calls = 0

    def guard(self, row):
        self.assertEqual(row,self.row)
        self.calls += 1
        return subprocess.Popen([sys.executable,'-c',"""
import sys
print('CHECK '+'a'*64,flush=True)
if sys.stdin.readline().strip()=='a'*64:
    print('RESULT {"expired":true}')
"""],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)

    def invoke(self, guard):
        retire(guard,self.root,self.src,'a',self.row,lambda: None)

    def test_duplicate(self):
        self.invoke(self.guard)
        self.invoke(self.guard)
        self.assertEqual(self.calls,1)
        self.assertEqual(json.loads((self.root/'history-retirement-a').read_text().splitlines()[1]),{'expired':True})

    def test_changed_after_first_compare(self):
        def reopen(row):
            (self.src/'proof').write_text('new evidence')
            return self.guard(row)
        with self.assertRaises(ValueError):
            self.invoke(reopen)
        self.invoke(self.guard)
        self.assertEqual(self.calls,1)
        self.assertEqual((self.root/'history-retirement-a').read_text(),'pending\n')
        self.assertEqual((self.src/'proof').read_text(),'new evidence')

    def test_substituted_root(self):
        def replace(row):
            self.src.rename(self.root/'saved')
            self.src.symlink_to(self.copy)
            return self.guard(row)
        with self.assertRaises(OSError):
            self.invoke(replace)

    def test_unbound_receipt(self):
        (self.root/'verified-a').write_text('foreign')
        with self.assertRaises(ValueError):
            self.invoke(self.guard)
        self.assertEqual(self.calls,0)

    def test_alias_before_confirmation(self):
        for target in (self.src, self.copy):
            (target/'other').write_text('original')
            os.chown(target/'other',UID,UID)
        def couple(row):
            (self.copy/'other').unlink()
            os.link(self.copy/'proof',self.copy/'other')
            return self.guard(row)
        with self.assertRaises(ValueError):
            self.invoke(couple)
        self.assertEqual((self.root/'history-retirement-a').read_text(),'pending\n')
        self.assertFalse((self.src/'other').samefile(self.src/'proof'))

    def test_foreign_owner(self):
        os.chown(self.src/'proof',1001,UID)
        with self.assertRaisesRegex(ValueError,'ownership'):
            self.invoke(self.guard)
        self.assertEqual(self.calls,0)

    def test_foreign_group_during_confirmation(self):
        def changed(row):
            os.chown(self.src/'proof',UID,1001)
            return self.guard(row)
        with self.assertRaises(ValueError):
            self.invoke(changed)
        self.assertEqual((self.root/'history-retirement-a').read_text(),'pending\n')

    def test_history_fence(self):
        old = self.root/'retirement-a'
        old.write_text('pending\n')
        self.invoke(self.guard)
        self.assertEqual(self.calls,0)
        old.write_text('pending\n{"expired": false,"skipReason":"dirty_or_untracked_files"}\n')
        def changed():
            raise ValueError('different HEAD')
        with self.assertRaisesRegex(ValueError,'HEAD'):
            retire(self.guard,self.root,self.src,'a',self.row,changed)
        self.invoke(self.guard)
        self.assertEqual(self.calls,0)

    def dispatch(self, tamper=False):
        import hashlib
        from unittest.mock import patch
        import history
        with patch.dict(os.environ, {'PROJECT_HOME':'/paperclip/project','HOST_DATA':str(self.root),
                                    'ARCHIVE_HOME':str(self.root),'RETIRE_VERIFIED':'1'}):
            import run
            cwd = Path('/paperclip/project/task-issue')
            self.row[1] = str(cwd)
            key = hashlib.sha256(json.dumps(self.row).encode()).hexdigest()
            target = self.root/'copies'/('git-'+key)
            target.mkdir()
            snap = target.with_name('snap-'+key)
            self.copy.rename(snap)
            (self.root/'project').mkdir()
            self.src.rename(self.root/'project/task-issue')
            (self.root/'verified-a').rename(self.root/('verified-'+key))
            history.seal(target,history.digest(target))
            certificate = self.root/('embedded-'+target.name)
            (self.root/'pool').mkdir()
            pack = self.root/'pool'/('a'*64+'.pack')
            pack.write_bytes(b'test')
            history.save_certificate(certificate,{'a'*64:hashlib.sha256(b'test').hexdigest()})
            def send(row):
                if tamper:
                    certificate.write_text('{}')
                    pack.unlink()
                return self.guard(row)
            with patch.object(run,'ROOT',cwd.parent),patch.object(run,'STORE',self.root), \
                    patch.object(run,'DATA',self.root),patch.object(run,'guard',send), \
                    patch.object(history,'compare_admin') as compare:
                if tamper:
                    with self.assertRaisesRegex(ValueError,'unbound embedded'):
                        run.process(self.row)
                else:
                    run.process(self.row)
                run.process(self.row)
                self.assertEqual(self.calls,1)
                compare.assert_called_with(snap,cwd,self.root,target)
                receipt = (self.root/('history-retirement-'+key)).read_text()
                self.assertEqual('expired' in receipt,not tamper)

    def test_process(self):
        self.dispatch()

    def test_process_tamper(self):
        self.dispatch(True)

    def test_verified_boundary_upgrade(self):
        old = self.root/'history-retirement-a'
        old.write_text('pending\n')
        self.invoke(self.guard)
        self.assertEqual(self.calls,0)
        proof = 'pending\n{"expired":false,"skipReason":"restore_point_too_large","reclaimedBytes":0}\n'
        def attempt(scope):
            retire(self.guard,self.root,self.src,'a',self.row,lambda: None,authorized=scope)
        scope = {'workspace':'a','other':'b'}
        for malformed in (proof.replace('false','0'),proof.replace(':0',':false')):
            old.write_text(malformed)
            attempt(scope)
        old.write_text(proof)
        self.invoke(self.guard)
        attempt({'third':'a','other':'b'})
        attempt({'workspace':'changed','other':'b'})
        self.assertEqual(self.calls,0)
        self.assertFalse((self.root/'boundary-retirement-a').exists())
        attempt(scope)
        attempt(scope)
        self.assertEqual(self.calls,1)
        self.assertEqual(old.read_text(),proof)
        self.assertIn('expired',(self.root/'boundary-retirement-a').read_text())
