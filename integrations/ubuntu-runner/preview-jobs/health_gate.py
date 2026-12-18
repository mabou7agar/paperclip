"""One missing health capture per installed manifest. Trusted release operator only."""
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from admission import protected, require
from doctor_delivery import on_termination
from doctor_recovery import scope_for
from doctor_receipt import sync_dir

ROOT = Path('/opt/paperclip/operators/preview-jobs')


def authorize(event, config, issue, now):
    p = scope_for(event)
    require(config['enabled'] is True and p['company'] == config['company'] and
            p['host'] == config['host'], 'disabled or wrong inventory')
    require(event['kind'] == 'doctor-health-v1' and event['installation'] == 'verified'
            and event['terminal'] == 'missing' and event['previousStopped'] is True
            and event['holds'] == [] and event['attempts'] == 0
            and type(event['attempts']) is int, 'not a missing result')
    require(type(event['observed']) is int and 0 <= now - event['observed'] < 3600,
            'stale event')
    require(issue['companyId'] == p['company'] and issue['id'] == p['issue'] and
            issue['statusVersion'] == p['version'] and issue['status'] in ('in_progress','blocked') and
            issue['assigneeAgentId'] == p['assignee'] and not issue.get('executionRunId')
            and not issue.get('checkoutRunId'), 'task changed or executing')
    require(re.fullmatch('[0-9a-f]{40}', event['installationReceipt']), 'missing install receipt')
    return dict(p, kind='doctor-health-v1', helper=config['helper'], helper_sha256=config['helper_sha256'])


def handle(event, config, issue, root, launch, now):
    p = authorize(event, config, issue, now)
    claims = root / 'claims'
    protected(claims, True)
    claim = claims / p['manifest']
    if claim.exists():
        return 'already-claimed'
    # Refuse concurrent claims even for different issue IDs on a shared runner.
    claim.mkdir(mode=0o700)
    sync_dir(claims)
    from doctor_receipt import publish
    publish(claim, 'scope.json', p)
    result = launch(p)
    if result.get('admitted') is False:
        publish(claim, 'refused.json', result)
        raise ValueError('preflight refused before launch')
    require(result['approval'] == p['approval'] and result['before'] == p['manifest']
            and result['after'] == p['manifest'], 'unbound result')
    publish(claim, 'receipt.json', result)
    require(result['verdict'] == 'pass', 'health check requires operator review')
    return on_termination(root.parent / 'events', p)


def launch(p, *, correction=None):
    hashes = {name: hashlib.sha256((HERE/name).read_bytes()).hexdigest()
              for name in ('admission.py','doctor_receipt.py','doctor_recovery.py')}
    raw = subprocess.check_output(
        ['/usr/bin/incus', 'exec', p['host'], '-T', '--', 'systemd-run', '--wait', '--pipe',
         '--quiet', '--unit=paperclip-health-' + p['manifest'], '-p', 'RuntimeMaxSec=600',
         '-p', 'KillMode=control-group', '-p', 'UMask=0077',
         '/usr/bin/python3', '-IB', '-c', (HERE/'health_preflight.py').read_text()],
        input=json.dumps([scope_for(p), hashes, correction]).encode(), timeout=650)
    return json.loads(raw)


def installation_finished(profile, build, document, *, stopped, verdict, holds, attempts, observed):
    """Trusted install finalizer only. Never subscribe to raw issue text."""
    from admission import canonical
    from publish import publish
    if verdict != 'missing' or stopped is not True or holds != [] or type(attempts) is not int or attempts != 0:
        return None
    p = scope_for(profile)
    event = dict(p, kind='doctor-health-v1', installationReceipt=build,
                 documentHash=hashlib.sha256(document['body'].encode()).hexdigest(),
                 revision=document['latestRevisionId'], previousStopped=stopped,
                 terminal=verdict, observed=observed, holds=holds, attempts=attempts,
                 installation='verified')
    data = canonical(event)
    key = hashlib.sha256(data).hexdigest()
    root = ROOT/'health'
    if not (root/'jobs'/key).exists() and not (root/'claims'/p['manifest']).exists():
        publish(root/'inbox', key, data)
    return key


def process(event):
    import runpy
    root = ROOT/'health'
    protected(root/'policy.json')
    config = json.loads((root/'policy.json').read_bytes())
    helper = Path(config['helper'])
    info = helper.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022,
            'untrusted helper')
    require(hashlib.sha256(helper.read_bytes()).hexdigest() == config['helper_sha256'], 'helper drift')
    read = runpy.run_path(str(helper))['native'].read
    p = scope_for(event)
    if (root/'claims'/p['manifest']).exists():
        return 'already-claimed'
    issue = read('/api/issues/' + p['issue'])
    require(re.fullmatch('[0-9a-f]{40}', event['installationReceipt']), 'invalid build')
    doc = read('/api/issues/' + p['issue'] + '/documents/' + 'operator-install-' + event['installationReceipt'][:8])
    require(hashlib.sha256(doc['body'].encode()).hexdigest() == event['documentHash']
            and doc['latestRevisionId'] == event['revision']
            and event['installationReceipt'] in doc['body'] and p['manifest'] in doc['body'] and p['candidate'] in doc['body'], 'stale installation')
    return handle(event, config, issue, root, launch, int(time.time()))


if __name__ == '__main__':
    from events import consume
    os.umask(0o077)
    require(os.geteuid() == 0, 'operator required')
    if consume(ROOT/'health', process):
        print('Health event held. Inspect claim before reconciliation.', file=sys.stderr)
