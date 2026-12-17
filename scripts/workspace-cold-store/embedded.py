"""Offline completion of embedded clones, only in a disposable restore."""
import hashlib
import os
from pathlib import Path
import re
import stat
import subprocess

from store import UID


def command(git, *args, source=subprocess.DEVNULL):
    return subprocess.check_output(
        ['git','--no-replace-objects','--git-dir='+str(git), *args],
        env={'PATH':'/usr/bin:/bin','GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null',
             'GIT_NO_LAZY_FETCH':'1','GIT_ALLOW_PROTOCOL':'','GIT_OPTIONAL_LOCKS':'0'},
        user=UID, group=UID, extra_groups=[], stdin=source, stderr=subprocess.DEVNULL,
        timeout=240)


def fail(error):
    raise error


def complete(git, pool):
    for root, dirs, files in os.walk(git,onerror=fail):
        if any((Path(root)/p).is_symlink() for p in dirs+files):
            raise ValueError('unsafe embedded link')
    for name in ('objects/info/alternates','objects/info/http-alternates','shallow',
                 'commondir','config.worktree','info/grafts','worktrees','modules'):
        if (git/name).exists():
            raise ValueError('nonportable embedded clone')
    # Never load checkout-supplied config or use its remote during verification.
    config = git/'config'
    saved = git/'config.cold-restore'
    if saved.exists() or not config.is_file():
        raise ValueError('unsupported config')
    config.rename(saved)
    try:
        head = command(git,'rev-parse','--verify','HEAD^{commit}').strip().decode()
        def missing():
            rows = command(git,'rev-list','--objects','--all','--reflog','--indexed-objects',
                           '--missing=print','--no-object-names').splitlines()
            return sorted(set(row[1:] for row in rows if row.startswith(b'?')))
        gaps = missing()
        receipt = {}
        if gaps:
            if not all(re.fullmatch(b'[0-9a-f]{40}',oid) for oid in gaps):
                raise ValueError('bad missing oid')
            key = hashlib.sha256(b''.join(oid+b'\n' for oid in gaps)).hexdigest()
            pack = pool/(key+'.pack')
            if not stat.S_ISREG(pack.lstat().st_mode):
                raise ValueError('unsafe pack')
            with pack.open('rb') as f:
                receipt[key] = hashlib.file_digest(f,'sha256').hexdigest()
                f.seek(0)
                command(git,'index-pack','--strict','--stdin',source=f)
        for marker in (git/'objects/pack').glob('*.promisor'):
            marker.unlink()
        if gaps and missing():
            raise ValueError('incomplete embedded clone')
        command(git,'fsck','--full','--cache','--no-dangling')
        print(git.parent.name,head,len(gaps),'supplemented, full fsck passed',flush=True)
        return receipt
    finally:
        saved.rename(config)


def hydrate(destination, pool):
    packs = {}
    for root, dirs, files in os.walk(destination,onerror=fail):
        if '.git' in dirs:
            dirs.remove('.git')
            git = Path(root)/'.git'
            if git.is_symlink():
                raise ValueError('unsafe git directory')
            packs.update(complete(git,pool))
    return packs
