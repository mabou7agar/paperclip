import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from embedded import hydrate
from store import UID


@unittest.skipUnless(os.getuid()==0,'isolated Linux fixture')
class Embedded(unittest.TestCase):
    def test_partial_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            os.chown(root,UID,UID)
            def git(*args, data=None):
                return subprocess.check_output(['git','-C',tmp,*args],
                    env={'PATH':'/usr/bin:/bin','GIT_CONFIG_GLOBAL':'/dev/null'},
                    input=data,user=UID,group=UID,extra_groups=[])
            git('init','-q','-b','main')
            for value in (b'old',b'new'):
                (root/'file').write_bytes(value)
                git('add','file')
                git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','test')
            oid = git('rev-parse','HEAD~:file')
            pack = git('pack-objects','--stdout',data=oid)
            raw = oid.strip().decode()
            (root/'.git/objects'/raw[:2]/raw[2:]).unlink()
            original = (root/'.git/config').read_bytes()
            with self.assertRaises(FileNotFoundError):
                hydrate(root,root)
            key = hashlib.sha256(oid).hexdigest()
            path = root/(key+'.pack')
            path.write_bytes(pack[:-8])
            with self.assertRaises(subprocess.CalledProcessError):
                hydrate(root,root)
            path.write_bytes(pack)
            self.assertEqual(hydrate(root,root),{key:hashlib.sha256(pack).hexdigest()})
            self.assertEqual(git('show','HEAD~:file'),b'old')
            self.assertEqual((root/'.git/config').read_bytes(),original)
            (root/'.git/objects/info/alternates').write_text('/tmp')
            with self.assertRaises(ValueError):
                hydrate(root,root)
