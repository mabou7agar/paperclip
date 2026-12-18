"""Single-use grants from the trusted board operator. No test launching here."""
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import time
from uuid import UUID

STATE = Path('/var/lib/paperclip-checks')
ROOT = Path('/srv/buildfarm')


def require(ok, message):
    if not ok:
        raise ValueError(message)


def protected(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    require(kind(info.st_mode) and info.st_uid == os.geteuid() and
            not info.st_mode & 0o077, 'untrusted operator state')


def fingerprint(values):
    return hashlib.sha256(json.dumps(values, separators=(',', ':')).encode()).hexdigest()


def evaluate(receipt, scope, manifest, image, now):
    project, commit, suite, selector, actor = scope
    require(re.fullmatch('[a-z][a-z0-9-]{0,63}', project) and
            re.fullmatch('[0-9a-f]{40}', commit) and
            re.fullmatch('[a-zA-Z0-9_-]{1,64}', actor), 'invalid target')
    require(suite == 'Feature' and re.fullmatch('[A-Z][A-Za-z0-9]{0,160}Test', selector),
            'only reviewed Feature class filters')
    require(receipt['scope'] == scope and receipt['kind'] == 'isolated-phpunit-v1',
            'wrong scope')
    require(receipt['manifest'] == manifest and receipt['image'] == image and
            re.fullmatch('sha256:[0-9a-f]{64}', image), 'runner drift')
    start, end = receipt['issued'], receipt['expires']
    require(type(start) is int and type(end) is int and
            start <= now < end <= start + 3600, 'expired grant')
    for key in ('company', 'issue', 'approval'):
        require(str(UUID(receipt[key])) == receipt[key], 'invalid binding')
    require(receipt['prior'] in ('missing', 'failed') and receipt['holds'] == [] and
            receipt['isolated'] is True and receipt['network'] == 'private', 'held')
    reviewers = set()
    for role in ('security', 'lead', 'cto'):
        vote = receipt['reviews'][role]
        require(vote['outcome'] == 'approved' and vote['commit'] == commit and
                vote['binding'] == fingerprint([scope, manifest, image, receipt['issue']]) and
                str(UUID(vote['reviewer'])) == vote['reviewer'], 'unverified review')
        reviewers.add(vote['reviewer'])
    require(len(reviewers) == 3 and str(UUID(receipt['author'])) == receipt['author']
            and receipt['author'] not in reviewers, 'review independence')


def canonical(data):
    return json.dumps(data, sort_keys=True, separators=(',', ':')).encode()


def ready_grant(state, build, composer, grant, now):
    protected(state, True)
    policy = state / 'policy.json'
    protected(policy)
    config = json.loads(policy.read_bytes())
    scope = grant['scope']
    project, revision, _, _, actor = scope
    manifest = hashlib.sha256((build / 'state/deployed.manifest').read_bytes()).hexdigest()
    evaluate(grant, scope, manifest, grant['image'], int(now()))
    require(not (state / 'revoked' / fingerprint(grant['approval'])).exists(), 'revoked grant')
    trusted = config['projects'][project]
    require(config['enabled'] is True and trusted['company'] == grant['company']
            and type(trusted['actors']) is list and actor in trusted['actors'] and trusted['manifest'] == manifest
            and trusted['image'] == grant['image'], 'outside policy')
    for role in ('cto', 'security', 'lead'):
        require(trusted[role] == grant['reviews'][role]['reviewer'], 'unexpected reviewer')
    request = dict(project=project, revision=revision, expected=grant['inputs'])
    require(re.fullmatch('[a-f0-9]{64}', request['expected']), 'inputs')
    job = composer / 'jobs' / hashlib.sha256(canonical(request)).hexdigest()
    for directory in (composer, composer / 'jobs', job):
        protected(directory, True)
    for item in ('request', 'ready.json'):
        protected(job / item)
    require((job / 'request').read_bytes() == canonical(request) and
            not any((job / name).exists() for name in ('hold.json', 'disputed.json')), 'dependency hold')
    raw = (job / 'ready.json').read_bytes()
    require(hashlib.sha256(raw).hexdigest() == grant['ready'], 'receipt changed')
    ready = json.loads(raw)
    require(re.fullmatch('[0-9a-f]{64}', ready['key']), 'cache key')
    require(ready['revision'] == revision and ready['project'] == project and
            ready['imageId'] == grant['image'] and ready['inputs'] == grant['inputs'], 'stale dependencies')
    return ready['key']


def admit(state, root, action, scope, image, now=time.time):
    require(action in ('check', 'claim'), 'action')
    protected(state, True)
    protected(state / 'grants', True)
    path = state / 'grants' / fingerprint(scope)
    protected(path)
    require(path.stat().st_size <= 16384, 'oversized grant')
    raw = path.read_bytes()
    receipt = json.loads(raw)
    # Actor, ticket or issuer changes must never reset the check budget.
    key = fingerprint(scope[:4])
    ledger = sqlite3.connect(state / 'attempts.sqlite', isolation_level=None)
    try:
        ledger.execute('PRAGMA synchronous=FULL')
        ledger.execute('BEGIN IMMEDIATE')
        ledger.execute('CREATE TABLE IF NOT EXISTS attempts (k TEXT PRIMARY KEY, approval TEXT UNIQUE, issue TEXT, digest TEXT, claimed INTEGER)')
        require(receipt['scope'] == scope and receipt['image'] == image, 'wrong request')
        key_digest = ready_grant(state, root, state.parent / 'paperclip-composer', receipt, now)
        require(path.read_bytes() == raw, 'grant changed')
        require(not ledger.execute('SELECT 1 FROM attempts WHERE k=? OR approval=?',
                                   (key, receipt['approval'])).fetchone(), 'already claimed')
        if action == 'claim':
            ledger.execute('INSERT INTO attempts VALUES(?,?,?,?,?)',
                           (key, receipt['approval'], receipt['issue'],
                            hashlib.sha256(raw).hexdigest(), int(now())))
        ledger.commit()
        return key_digest
    finally:
        ledger.close()


if __name__ == '__main__':
    os.umask(0o077)
    require(os.geteuid() == 0 and len(sys.argv) == 8, 'operator invocation')
    print(admit(STATE, ROOT, sys.argv[1], sys.argv[2:7], sys.argv[7]))
