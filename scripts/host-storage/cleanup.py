"""Root host housekeeping. Only immutable private regular BuildKit cache is eligible."""
import argparse
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import time

DOCKER = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock', 'buildx']
MAX_BATCH = 16
AGE_HOURS = 168


def expired(record, now):
    if record['InUse'] is not False or record['Shared'] is not False or record['Type'] != 'regular':
        return False
    # Buildx du can ignore until and renders LastUsedAt as relative text.
    # Require independent timestamps from the local engine, in UTC.
    for key in ('CreatedAt', 'LastUsedAt'):
        stamp = record.get(key)
        if not isinstance(stamp, str) or not stamp.endswith('Z'):
            return False
        value = datetime.fromisoformat(stamp[:-1] + '+00:00').timestamp()
        if value <= 0 or now - value < AGE_HOURS * 3600:
            return False
    return True


def expired_ids():
    response = subprocess.check_output([
        '/usr/bin/curl', '-qfsS', '--noproxy', '*', '--unix-socket', '/var/run/docker.sock',
        'http://localhost/system/df?type=build-cache'
    ], timeout=60)
    records = json.loads(response)['BuildCache']
    now = time.time()
    return {r['ID'] for r in records if expired(r, now)}


def docker(action, *args):
    proc = subprocess.run([*DOCKER, action, '--builder', 'default', *args],
                          check=True, text=True, stdout=subprocess.PIPE, timeout=90)
    if action == 'du':
        old = expired_ids()
        rows = [json.loads(line) for line in proc.stdout.splitlines()]
        return '\n'.join(json.dumps(dict(row, Expired=row['ID'] in old)) for row in rows)
    return proc.stdout


def filters(key=None):
    result = ['--filter', 'type=regular', '--filter', f'until={AGE_HOURS}h']
    if key is not None:
        if not re.fullmatch('[a-z0-9]{25}', key):
            raise ValueError('unexpected cache id')
        result.extend(['--filter', 'id=' + key])
    return result


def inventory(run, key=None):
    output = run('du', *filters(key), '--format', '{{json .}}')
    return [json.loads(line) for line in output.splitlines()]


def eligible(row):
    return (row['Expired'] is True and row['Type'] == 'regular' and row['Shared'] is False
            and row['Reclaimable'] is True and row['Mutable'] is False
            and re.fullmatch('[a-z0-9]{25}', row['ID']) is not None)


def sweep(run, apply):
    rows = inventory(run)
    keys = sorted({r['ID'] for r in rows if eligible(r)})
    removed, retained, unconfirmed = [], [], []
    for key in keys[:MAX_BATCH] if apply else ():
        current = inventory(run, key)
        if len(current) != 1 or current[0]['ID'] != key or not eligible(current[0]):
            continue
        # Reapply the age and identity predicates inside BuildKit. A record
        # used again since inspection is no longer old enough. Never use -a.
        output = run('prune', '--force', *filters(key))
        # A fresh build may refresh the record and cause prune to skip it.
        # Query by identity alone, independently of type, age or eligibility.
        found = run('du', '--filter', 'id=' + key, '--format', '{{json .}}')
        if found.strip():
            retained.append(key)
        elif any(line.split()[:1] == [key] for line in output.splitlines()):
            removed.append(key)
        else:
            unconfirmed.append(key)
    return dict(scanned=len(rows), eligible=len(keys), removed=removed,
                retained=retained, unconfirmed=unconfirmed)


def usage():
    stat = os.statvfs('/')
    return 100 * (1 - stat.f_bavail / stat.f_blocks)


def execute(state, apply, run=docker, measure=usage, clock=time.time):
    now = clock()
    before = measure()
    if before >= 40:
        print('<4>Disk target exceeded. Review retained storage. No broader prune.', flush=True)
    last = state / 'last-sweep'
    pressure = before >= 39.5
    interval = 3600 if pressure else 86400
    if apply and last.exists() and 0 <= now - float(last.read_text()) < interval:
        return
    report = sweep(run, apply)
    after = measure()
    print(json.dumps(dict(report, apply=apply, before=round(before, 3),
                          after=round(after, 3), pressure=pressure,
                          attention=after >= 40)), flush=True)
    if apply:
        temp = state / 'last-sweep.tmp'
        temp.write_text(str(now))
        os.replace(temp, last)
        if before < 40 <= after:
            print('<4>Disk target exceeded during housekeeping.')


if __name__ == '__main__':
    cli = argparse.ArgumentParser()
    cli.add_argument('--apply', action='store_true')
    args = cli.parse_args()
    directory = Path('/var/lib/paperclip-host-storage')
    if not args.apply:
        execute(directory, False)
    else:
        with (directory / 'lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            execute(directory, True)
