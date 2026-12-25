"""One bounded sweep per timer invocation. Project configuration is host-only."""
import fcntl
import hashlib
import json
import os
import subprocess
from pathlib import Path

from budget import pinned, budget
from store import UID, archive
from retire import retire
from history import qualify, certify

BASE = Path(__file__).resolve().parent
ROOT = Path(os.environ['PROJECT_HOME'])/'.paperclip/worktrees'
DATA = Path(os.environ['HOST_DATA'])
STORE = Path(os.environ['ARCHIVE_HOME'])
GUARD = (BASE/'guard.mjs').read_text()


def guard(row=None):
    return subprocess.Popen(['docker','exec','-i','-u','node','-w','/app',
        '-e','PROJECT_ID','-e','COMPANY_ID','-e','PAPERCLIP_GIT_RESTORE_POINTS_ENABLED=true','-e','COLD_REQUEST='+json.dumps(row),
        os.environ['CONTAINER'],'server/node_modules/.bin/tsx','--input-type=module',
        '--eval',GUARD], stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)


def rows(proc):
    for line in proc.stdout:
        if line.startswith('COLD '):
            yield json.loads(line[5:])


def process(row, *, authorized=None):
    workspace, cwd, issue, version = row
    if cwd != str(ROOT/('task-'+issue)):
        return
    location = DATA/Path(cwd).relative_to('/paperclip')
    key = hashlib.sha256(json.dumps(row).encode()).hexdigest()
    if authorized is not None and authorized.get(workspace) != key:
        return
    receipt = STORE/('verified-'+key)
    copies = STORE/'copies'
    history = copies/('git-'+key)
    snapshot = copies/('snap-'+key)
    if receipt.exists():
        if not history.exists():
            reservation = STORE/('upgrade-'+key)
            try:
                reservation.touch(exist_ok=False)
            except FileExistsError:
                return
            with pinned(location) as source:
                qualify(source,snapshot,Path(cwd),DATA,copies,key)
            return
        if os.environ.get('RETIRE_VERIFIED') == '1':
            retire(guard, STORE, location, key, row,
                   lambda: certify(snapshot,target=history,cwd=Path(cwd),data=DATA),
                   authorized=authorized)
        return
    if (STORE/('hold-'+key)).exists():
        return
    # Read-only copy and restore outside the project lock.
    hold = STORE/('hold-'+key)
    hold.write_text(workspace)
    with pinned(location) as source:
        if os.fstat(source).st_uid != UID:
            raise ValueError('unexpected owner')
        snapshot = archive(source, STORE/'copies','snap-'+key)
        qualify(source,snapshot,Path(cwd),DATA,copies,key)
    hold.rename(receipt)
    print(workspace,key,'verified',flush=True)


if __name__ == '__main__':
    os.umask(0o077)
    with budget(STORE), (STORE/'lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with guard() as listing:
            candidates = list(rows(listing))
            if listing.wait():
                raise RuntimeError('listing failed')
        for item in candidates:
            try:
                process(item)
            except (OSError,ValueError,subprocess.SubprocessError) as exc:
                print(item[0],type(exc).__name__,'held',flush=True)
                continue
