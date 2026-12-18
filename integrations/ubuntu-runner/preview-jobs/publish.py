"""Trusted release operator adapter. Never expose this input to the agent."""
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from admission import STATE, ROOT, canonical, ready_grant, fingerprint, protected, require



def publish(folder, key, raw):
    protected(folder, True)
    require(re.fullmatch('[a-f0-9]{64}', key), 'key')
    with tempfile.NamedTemporaryFile(dir=folder.parent) as tmp:
        tmp.write(raw)
        tmp.flush()
        os.fsync(tmp.fileno())
        try:
            os.link(tmp.name, folder / key)
        except FileExistsError:
            protected(folder / key)
            require((folder / key).read_bytes() == raw, 'conflicting event')
        fd = os.open(folder, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def authorize(state, build, composer, grant, now=time.time):
    require(len(canonical(grant)) <= 16384, 'oversized grant')
    ready_grant(state, build, composer, grant, now)
    scope = grant['scope']
    ledger = sqlite3.connect(state / 'attempts.sqlite', isolation_level=None)
    try:
        ledger.execute('BEGIN IMMEDIATE')
        if ledger.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempts'").fetchone():
            require(not ledger.execute('SELECT 1 FROM attempts WHERE k=? OR approval=?',
                                       (fingerprint(scope[:4]), grant['approval'])).fetchone(), 'already claimed')
        publish(state / 'grants', fingerprint(scope), canonical(grant))
        ledger.commit()
    finally:
        ledger.close()


def revoke(state, scope, expected):
    protected(state, True)
    folder = state / 'grants'
    protected(folder, True)
    path = folder / fingerprint(scope)
    ledger = sqlite3.connect(state / 'attempts.sqlite', isolation_level=None)
    try:
        ledger.execute('BEGIN IMMEDIATE')
        protected(path)
        record = json.loads(path.read_bytes())
        require(record['scope'] == scope and record['approval'] == expected, 'grant changed')
        if ledger.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempts'").fetchone():
            require(not ledger.execute('SELECT 1 FROM attempts WHERE k=?',
                                       (fingerprint(scope[:4]),)).fetchone(), 'already claimed')
        archive = state / 'revoked'
        archive.mkdir(mode=0o700, exist_ok=True)
        publish(archive, fingerprint(expected), canonical(record))
        path.unlink()
        ledger.commit()
    finally:
        ledger.close()


if __name__ == '__main__':
    os.umask(0o077)
    require(os.geteuid() == 0, 'operator only')
    request = json.load(sys.stdin)
    if sys.argv[1:] == ['revoke']:
        revoke(STATE, request['scope'], request['approval'])
    else:
        require(len(sys.argv) == 1, 'unexpected arguments')
        authorize(STATE, ROOT, Path('/var/lib/paperclip-composer'), request)
