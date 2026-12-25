import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from budget import pinned
from history import qualify, recover, audit
from store import archive, UID


@unittest.skipUnless(os.getuid()==0,'isolated Linux root fixture')
class History(unittest.TestCase):
    def test_unpublished(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            root.chmod(0o711)
            data = root/'data'
            base = data/'project/app'
            live = base/'.paperclip/worktrees/task-a'
            store = root/'store'
            for folder in (store,data):
                folder.mkdir()
                os.chown(folder,UID,UID)

            def git(cwd,*args):
                return subprocess.check_output(['git','-C',str(cwd),*args],
                      user=UID,group=UID,extra_groups=[],text=True,
                      env={'PATH':'/usr/bin:/bin','GIT_CONFIG_GLOBAL':'/dev/null'}).strip()

            git(data,'init','-q','-b','main','project/app')
            git(base,'-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-qm','base')
            git(base,'worktree','add','-qb','topic',str(live))

            def write(path,text):
                path.write_text(text)
                os.chown(path,UID,UID)

            write(live/'file','committed')
            git(live,'add','file')
            git(live,'-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','unpublished')
            oid = git(live,'rev-parse','HEAD')
            write(live/'file','staged')
            git(live,'add','file')
            write(live/'file','working')
            (live/'.claude').mkdir()
            os.chown(live/'.claude',UID,UID)
            write(live/'.claude/settings.local.json','private')
            write(live/'evidence.mp4','evidence')
            admin = base/'.git/worktrees/task-a'
            for f in [live/'.git',admin/'gitdir']:
                write(f,f.read_text().replace(str(data),'/paperclip'))
            cwd = Path('/paperclip/project/app/.paperclip/worktrees/task-a')
            with pinned(live) as fd:
                snap = archive(fd,store,'snap-a')
                qualify(fd,snap,cwd,data,store,'a')
            write(admin/'HEAD','0'*40+'\n')
            with self.assertRaises(ValueError):
                audit(snap,cwd,data,store/'git-a')
            base.rename(root/'unavailable')
            restored=root/'offline'
            recover(snap,store/'git-a',restored)
            self.assertEqual(git(restored,'rev-parse','HEAD'),oid)
            self.assertEqual(git(restored,'show','HEAD:file'),'committed')
            self.assertEqual(git(restored,'show',':file'),'staged')
            self.assertEqual((restored/'file').read_text(),'working')
            self.assertEqual((restored/'.claude/settings.local.json').read_text(),'private')
            self.assertEqual((restored/'evidence.mp4').read_text(),'evidence')

    def test_staged_only_missing(self):
        from history import digest, seal
        from retire import retire
        from unittest.mock import Mock
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            root.chmod(0o711)
            source=root/'source'
            copies=root/'copies'
            for d in [source,copies]:
                d.mkdir()
                os.chown(d,UID,UID)
            def git(*args):
                return subprocess.check_output(['git','-C',str(source),*args],text=True,
                    user=UID,group=UID,extra_groups=[],env={'PATH':'/usr/bin:/bin'}).strip()
            git('init','-qb','main')
            git('-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-qm','head')
            head=git('rev-parse','HEAD')
            (source/'file').write_text('staged')
            git('add','file')
            blob=git('rev-parse',':file')
            (source/'file').write_text('different')
            target=copies/'git-a'
            admin=target/'0/admin'
            admin.mkdir(parents=True)
            gitdir=source/'.git'
            (gitdir/'objects').rename(target/'0/objects')
            (gitdir/'index').rename(admin/'index')
            import shutil
            shutil.rmtree(gitdir)
            gitdir.write_text('gitdir: unused')
            for name in ['gitdir','commondir','HEAD']:
                (admin/name).write_text(head)
            (target/'refs.json').write_text('[[".","'+head+'"]]')
            subprocess.run(['chown','-R','1000:1000',source,target],check=True)
            with pinned(source) as fd:
                snapshot=archive(fd,copies,'snap-a')
            seal(target,digest(target))
            (root/'verified-a').write_text('test')
            (target/'0/objects'/blob[:2]/blob[2:]).unlink()
            guard=Mock()
            with self.assertRaisesRegex(ValueError,'integrity'):
                retire(guard,root,source,'a',['test'],lambda:audit(snapshot,source,root,target))
            guard.assert_not_called()
            with self.assertRaises(subprocess.CalledProcessError):
                recover(snapshot,target,root/'bad')

    def test_corrupt_before_qualification(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            root.chmod(0o711)
            data=root/'data'
            copies=root/'copies'
            for folder in (data,copies):
                folder.mkdir()
                os.chown(folder,UID,UID)
            base=data/'project/app'
            live=base/'.paperclip/worktrees/task-a'
            def git(cwd,*args):
                return subprocess.check_output(['git','-C',str(cwd),*args],text=True,
                    user=UID,group=UID,extra_groups=[],env={'PATH':'/usr/bin:/bin'}).strip()
            git(data,'init','-q','-b','main','project/app')
            git(base,'-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-qm','head')
            git(base,'worktree','add','-qb','topic',str(live))
            (live/'file').write_text('staged')
            os.chown(live/'file',UID,UID)
            git(live,'add','file')
            blob=git(live,'rev-parse',':file')
            (live/'file').write_text('working')
            obj=base/'.git/objects'/blob[:2]/blob[2:]
            import zlib
            obj.write_bytes(zlib.compress(b'blob 6\x00broken'))
            for path in [live/'.git',base/'.git/worktrees/task-a/gitdir']:
                path.write_text(path.read_text().replace(str(data),'/paperclip'))
            with pinned(live) as fd:
                snapshot=archive(fd,copies,'snap-a')
                with self.assertRaises(subprocess.CalledProcessError):
                    qualify(fd,snapshot,Path('/paperclip/project/app/.paperclip/worktrees/task-a'),data,copies,'a')
            self.assertFalse((root/'full-integrity-git-a').exists())
            self.assertFalse((copies/'git-a').exists())
