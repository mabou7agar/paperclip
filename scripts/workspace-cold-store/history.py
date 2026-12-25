"""Portable copies of linked worktree indexes, heads and object databases."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile

from budget import pinned
from embedded import hydrate
from store import UID, restore, sync, verify, link_groups

OID = re.compile(r'[0-9a-f]{40}')


def read_file(base, name):
    with pinned(base) as fd:
        with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), 'rb') as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                raise ValueError('not regular')
            return f.read(8192).decode().rstrip('\n')


def resolve_head(admin, common):
    head = read_file(admin, 'HEAD')
    if OID.fullmatch(head):
        return head
    if not re.fullmatch(r'ref: refs/heads/[A-Za-z0-9_.@/-]+', head) or '..' in head:
        raise ValueError('unsupported branch')
    ref = head[5:]
    try:
        target = common/ref
        oid = read_file(target.parent, target.name)
    except FileNotFoundError:
        with pinned(common) as fd:
            with os.fdopen(os.open('packed-refs',os.O_RDONLY|os.O_NOFOLLOW,dir_fd=fd)) as f:
                oid = next((s[:40] for s in f if s[40:] == ' '+ref+'\n'), '')
    if not OID.fullmatch(oid):
        raise ValueError('missing head')
    return oid


def linked(snapshot, cwd, data):
    project = cwd.parents[3]
    for root, dirs, files in os.walk(snapshot, followlinks=False):
        if '.git' in dirs:
            if (Path(root)/'.git').is_symlink():
                raise ValueError('unexpected git symlink')
            dirs.remove('.git')
        if '.git' not in files:
            continue
        rel = Path(root).relative_to(snapshot)
        pointer = read_file(Path(root), '.git')
        if not pointer.startswith('gitdir: '):
            raise ValueError('unexpected git pointer')
        remote = Path(pointer[8:])
        parts = remote.relative_to(project).parts
        if (len(parts)!=4 or parts[1:3]!=('.git','worktrees')
                or any(p in ('..','.') for p in parts)):
            raise ValueError('untrusted admin path')
        admin = data/remote.relative_to('/paperclip')
        common = admin.parents[1]
        if (read_file(admin,'gitdir') != str(cwd/rel/'.git') or
                read_file(admin,'commondir') != '../..'):
            raise ValueError('pointer mismatch')
        yield rel, admin, common


def capture(snapshot, cwd, data, target):
    target.mkdir(mode=0o700)
    os.chown(target,UID,UID)
    refs = []
    for rel, admin, common in linked(snapshot,cwd,data):
        head = resolve_head(admin,common)
        folder = target/str(len(refs))
        folder.mkdir()
        os.chown(folder,UID,UID)
        for name,path in [('admin',admin),('objects',common/'objects')]:
            with pinned(path) as fd:
                seed = next(target.parent.parent.glob('git-*/'+folder.name+'/'+name),None)
                options = ['--link-dest='+str(seed)] if seed and not link_groups(seed) else []
                sync(fd,folder/name,*options)
                verify(fd,folder/name)
        if resolve_head(admin,common) != head:
            raise ValueError('branch changed')
        refs.append((str(rel),head))
    if not refs or refs[0][0] != '.':
        raise ValueError('missing linked workspace')
    (target/'refs.json').write_text(json.dumps(refs))
    return refs


def digest(target):
    h = hashlib.sha256()
    with pinned(target) as fd:
        def fail(exc):
            raise exc
        for directory, dirs, files, parent in os.fwalk('.', dir_fd=fd, onerror=fail):
            dirs.sort()
            for name in dirs + sorted(files):
                entry = os.stat(name,dir_fd=parent,follow_symlinks=False)
                h.update(json.dumps([directory,name,entry.st_mode,entry.st_uid,entry.st_gid]).encode()+b'\0')
                if stat.S_ISDIR(entry.st_mode):
                    continue
                if not stat.S_ISREG(entry.st_mode):
                    raise ValueError('unsafe companion')
                with os.fdopen(os.open(name,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=parent),'rb') as f:
                    h.update(hashlib.file_digest(f,'sha256').digest())
    return h.hexdigest()


def seal(target, value):
    marker = target.parent.parent/('full-integrity-'+target.name)
    with marker.open('x') as stream:
        stream.write(value)
        stream.flush()
        os.fsync(stream.fileno())
    with pinned(marker.parent) as fd:
        os.fsync(fd)


def audit(snapshot,cwd,data,target):
    marker = target.parent.parent/('full-integrity-'+target.name)
    if marker.read_text() != digest(target):
        raise ValueError('companion integrity mismatch')
    compare_admin(snapshot,cwd,data,target)


def compare_admin(snapshot, cwd, data, target):
    refs = json.loads((target/'refs.json').read_text())
    seen = []
    for n,(rel,admin,common) in enumerate(linked(snapshot,cwd,data)):
        with pinned(admin) as fd:
            verify(fd,target/str(n)/'admin')
        seen.append([str(rel),resolve_head(admin,common)])
    if not seen or seen!=refs:
        raise ValueError('changed git metadata')


def recover(snapshot, target, destination, *, supplements=None):
    restore(snapshot,destination)
    packs = hydrate(destination, snapshot.parent.parent/'pool')
    if supplements is not None:
        supplements.update(packs)
    refs = json.loads((target/'refs.json').read_text())
    for n,(relative,head) in enumerate(refs):
        rel = Path(relative)
        if rel.is_absolute() or '..' in rel.parts or not OID.fullmatch(head):
            raise ValueError('bad manifest')
        git = destination/rel/'.git'
        with pinned(git.parent) as fd:
            os.unlink('.git',dir_fd=fd)
        folder = target/str(n)
        restore(folder/'admin',git)
        for name in ('commondir','gitdir'):
            (git/name).unlink()
        complete_git(git,folder,head)
    return refs


def qualify(source,snapshot,cwd,data,store,key):
    target = store/('git-'+key)
    if not target.exists():
        with tempfile.TemporaryDirectory(dir=store) as temp:
            os.chown(temp,UID,UID)
            draft = Path(temp)/'history'
            capture(snapshot,cwd,data,draft)
            integrity = digest(draft)
            check = Path(temp)/'restored'
            packs = {}
            refs = recover(snapshot,draft,check,supplements=packs)
            verify(source,snapshot)
            compare_admin(snapshot,cwd,data,draft)
            os.rename(draft,target)
            subprocess.run(['sync','-f',target],check=True)
            seal(target,integrity)
            save_certificate(store.parent/("embedded-"+target.name), packs)
            print(key,'offline heads',refs,flush=True)
    audit(snapshot,cwd,data,target)


def complete_git(git,folder,head):
    (git/'HEAD').unlink()
    with (git/'HEAD').open('x') as f:
        os.fchown(f.fileno(),UID,UID)
        f.write(head+'\n')
    if not (git/'refs').exists():
        (git/'refs').mkdir()
        os.chown(git/'refs',UID,UID)
    restore(folder/'objects',git/'objects')
    for root, dirs, files in os.walk(git):
        if any((Path(root)/p).is_symlink() for p in dirs+files):
            raise ValueError('unexpected git link')
    for name in ('objects/info/alternates','objects/info/http-alternates','config','config.worktree','hooks'):
        if (git/name).exists():
            raise ValueError('external Git configuration')
    subprocess.run(['git','--no-replace-objects','--git-dir='+str(git),'fsck',
                    '--cache','--full','--no-dangling','--no-reflogs'],
                   env={'PATH':'/usr/bin:/bin','GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null',
                        'GIT_NO_LAZY_FETCH':'1'}, user=UID,group=UID,extra_groups=[],
                   check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)


def certify(snapshot, target, cwd, data):
    # Also upgrade existing linked-only receipts before the first retirement.
    store = snapshot.parent.parent
    certificate = store/('embedded-'+target.name)
    audit(snapshot,cwd,data,target)
    if not certificate.exists():
        (store/('checking-'+target.name)).touch(exist_ok=False)
        packs = {}
        with tempfile.TemporaryDirectory(dir=snapshot.parent) as tmp:
            os.chown(tmp,UID,UID)
            refs = recover(snapshot,target,Path(tmp)/'restore',supplements=packs)
            print(target.name,'restored',refs,flush=True)
        audit(snapshot,cwd,data,target)
        save_certificate(certificate,packs)
    contents = certificate.read_bytes()
    if (store/('seal-'+certificate.name)).read_text() != certificate_digest(certificate,contents):
        raise ValueError('unbound embedded certificate')
    for key,expected in json.loads(contents).items():
        if not re.fullmatch('[0-9a-f]{64}',key):
            raise ValueError('invalid pack key')
        with (store/'pool'/(key+'.pack')).open('rb') as f:
            if hashlib.file_digest(f,'sha256').hexdigest()!=expected:
                raise ValueError('changed supplement')


def certificate_digest(certificate,contents):
    companion = certificate.name.removeprefix('embedded-')
    seal = (certificate.parent/('full-integrity-'+companion)).read_bytes()
    return hashlib.sha256(certificate.name.encode()+b'\0'+seal+b'\0'+contents).hexdigest()


def save_certificate(certificate, packs):
    contents = json.dumps(packs)
    with certificate.open('x') as f:
        f.write(contents)
        f.flush()
        os.fsync(f.fileno())
    with (certificate.parent/('seal-'+certificate.name)).open('x') as f:
        f.write(certificate_digest(certificate,contents.encode()))
        f.flush()
        os.fsync(f.fileno())
    with pinned(certificate.parent) as fd:
        os.fsync(fd)
