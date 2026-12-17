"""Trusted runner hooks. Only the synthetic tenant template crosses job boundaries."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile

LIMIT = 128 << 20
STAMP = "SELECT fingerprint FROM hermas_fixture_template LIMIT 2"
UNSUPPORTED = b"""SELECT (SELECT count(*) FROM information_schema.tables WHERE table_schema='preview_template' AND table_type!='BASE TABLE') + (SELECT count(*) FROM information_schema.triggers WHERE trigger_schema='preview_template') + (SELECT count(*) FROM information_schema.routines WHERE routine_schema='preview_template') + (SELECT count(*) FROM information_schema.events WHERE event_schema='preview_template')"""
COUNT = "SELECT count(*) FROM information_schema.tables WHERE table_schema='preview_template' AND table_type='BASE TABLE'"
CLIENT = ['mysql','--binary-mode','--local-infile=0','--skip-reconnect','-N','-B','preview_template']
DUMP = ['mysqldump','--single-transaction','--no-tablespaces','--set-gtid-purged=OFF',
        '--order-by-primary','--skip-triggers','--skip-comments','--hex-blob','--skip-add-drop-table','preview_template']


def require(ok, msg):
    if not ok:
        raise ValueError(msg)


class PreviewMysql:
    def __init__(self, container):
        require(re.fullmatch(r'bfprev-[a-zA-Z0-9-]+-mysql', container), 'container')
        self.container = container

    def execute(self, args, data=b''):
        # Use only the private job's unprivileged database user. No credentials on host.
        cmd = ['docker','exec','-i',self.container,'sh','-ec',
               'export MYSQL_PWD="$MYSQL_PASSWORD"; tool=$1; shift; exec "$tool" -upreview -h127.0.0.1 "$@"',
               'preview', *args]
        with tempfile.TemporaryFile() as out:
            import resource
            def bound():
                resource.setrlimit(resource.RLIMIT_FSIZE, (LIMIT, LIMIT))
            subprocess.run(cmd, input=data, stdout=out, stderr=subprocess.DEVNULL,
                           timeout=120, check=True, preexec_fn=bound)
            require(out.tell() < LIMIT, 'template too large')
            out.seek(0)
            return out.read()

    def identity(self):
        # The runner grants ALL on preview databases to this user.
        require(int(self.execute(CLIENT, UNSUPPORTED))==0,'unsupported template objects')
        count = int(self.execute(CLIENT, COUNT.encode()))
        if not count:
            return None
        stamp = self.execute(CLIENT, STAMP.encode()).decode().strip()
        require(count > 1 and re.fullmatch('[a-f0-9]{64}', stamp), 'invalid template')
        return [count, stamp]


def cache_key(project, commit, definition, image):
    require(re.fullmatch('[a-z][a-z0-9-]{0,63}', project), 'project')
    require(re.fullmatch('[a-f0-9]{40}', commit), 'app')
    require(re.fullmatch('[a-f0-9]{64}', definition), 'runner')
    require(re.fullmatch('sha256:[a-f0-9]{64}', image), 'mysql')
    return hashlib.sha256(json.dumps([1, project, commit, definition, image]).encode()).hexdigest()


def restored_matches(saved, restored):
    # MySQL 8 makes the implied charset explicit when importing a column
    # with a named collation. Compare one DDL column at a time, never data.
    if saved == restored:
        return True
    column = re.compile(
        rb"  `[^`\\\r\n]+` (?:varchar\([0-9]+\)|char\([0-9]+\)|(?:medium|long|tiny)?text|"
        rb"(?:enum|set)\('(?:[^'\\]|\\.|'')*'(?:,'(?:[^'\\]|\\.|'')*')*\))"
        rb"(?= COLLATE utf8mb4_unicode_ci(?: |,|$))"
    )
    old, new = saved.split(b'\n'), restored.split(b'\n')
    if len(old) != len(new):
        return False
    in_table = False
    for a, b in zip(old, new):
        if a == b:
            if a.startswith(b'CREATE TABLE `'):
                in_table = True
            elif a.startswith(b')'):
                in_table = False
            continue
        match = column.match(a) if in_table else None
        if not match or a[:match.end()] + b' CHARACTER SET utf8mb4' + a[match.end():] != b:
            return False
    return not in_table


def snapshot(root, key, database, *, capture):
    # Single bounded slot. A miss is a cold build, not a second attempt.
    root.mkdir(mode=0o700, exist_ok=True)
    st = root.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.geteuid() and not st.st_mode & 0o077, 'unsafe cache')
    path = root / 'template'
    with (root / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if capture:
            identity = database.identity()
            require(identity, 'missing template')
            body = database.execute(DUMP)
            require(0 < len(body) < LIMIT, 'dump length')
            meta = [key, identity, hashlib.sha256(body).hexdigest()]
            with tempfile.NamedTemporaryFile(dir=root, delete=False) as f:
                try:
                    f.write(json.dumps(meta).encode()+b'\n'+body)
                    f.flush()
                    os.fsync(f.fileno())
                    os.replace(f.name, path)
                finally:
                    Path(f.name).unlink(missing_ok=True)
            return 'saved'
        if not path.exists():
            return 'cold'
        st = path.lstat()
        require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid() and
                not st.st_mode & 0o077 and st.st_size < LIMIT+1024, 'unsafe snapshot')
        with path.open('rb') as src:
            saved, identity, digest = json.loads(src.readline(1024))
            if saved != key:
                return 'cold'
            body = src.read(LIMIT)
        require(body and hashlib.sha256(body).hexdigest() == digest, 'snapshot corrupt')
        require(database.identity() is None, 'target not empty')
        database.execute(CLIENT, body)
        require(database.identity() == identity, 'restore mismatch')
        require(restored_matches(body, database.execute(DUMP)), 'restored content mismatch')
        return 'restored'
