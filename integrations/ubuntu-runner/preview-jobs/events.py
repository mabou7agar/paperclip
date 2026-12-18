"""Consume immutable terminal profiles from the operator's private spool."""
from contextlib import closing
import hashlib
import re
import json
import os
from pathlib import Path
import sqlite3
import secrets
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from admission import protected, require
from handoff import handoff


def mark_hold(job, reason):
    try:
        fd = os.open(job / 'hold', os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        return
    with os.fdopen(fd, 'w') as stream:
        stream.write(reason)


def consume(root, send):
    inbox, jobs = root / 'inbox', root / 'jobs'
    for directory in (root, inbox, jobs):
        protected(directory, True)
    held = False
    for job in jobs.iterdir():
        if (re.fullmatch('[a-f0-9]{64}', job.name) and job.is_dir()
                and not (job / 'hold').exists() and not (job / 'verified').exists()):
            mark_hold(job, 'Interrupted claim')
            held = True
    for entry in sorted(inbox.iterdir()):
        if not re.fullmatch('[a-f0-9]{64}', entry.name):
            entry.rename(jobs / ('invalid-' + secrets.token_hex(16)))
            held = True
            continue
        # Only the process which renamed the event may attempt delivery.
        try:
            claimed = jobs / entry.name
            claimed.mkdir(mode=0o700)
        except FileExistsError:
            # Never requeue or leave an interrupted duplicate in a watched path.
            entry.rename(jobs / ('duplicate-' + secrets.token_hex(16)))
            if not (claimed / 'verified').exists():
                held = True
            continue
        profile = claimed / "profile"
        try:
            entry.rename(profile)
            protected(profile)
            require(profile.stat().st_size <= 65536, 'oversized profile')
            data = profile.read_bytes()
            require(hashlib.sha256(data).hexdigest() == entry.name, 'wrong event')
            request = json.loads(data)
            require(type(request.get('wait_seconds', 0)) is int and
                    request.get('wait_seconds', 0) == 0, 'bad wait')
            if request.get('kind') != 'doctor-health-v1':
                require(type(request['cases']) is list and request['cases'] and len(set(request['cases'])) == len(request['cases']), 'cases')
            send(request)
        except Exception as error:
            mark_hold(claimed, type(error).__name__)
            held = True
        else:
            (claimed / 'verified').touch()
    return held


if __name__ == '__main__':
    os.umask(0o077)
    require(os.geteuid() == 0, 'board operator only')
    base = Path('/opt/paperclip/operators/preview-jobs')
    with closing(sqlite3.connect(base / 'handoff.sqlite')) as ledger:
        if consume(base / 'events', lambda p: handoff(p, ledger)):
            sys.exit('Evidence held. Inspect job receipts before reconciliation.')
