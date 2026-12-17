"""Read-only Paperclip contributor evidence. Never grants execution or approval."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
from uuid import UUID

ROOT = Path('/var/lib/paperclip-contributors')


def need(ok, reason):
    if not ok:
        raise ValueError(reason)


def facts(packet):
    scope = packet["scope"]
    keys = ['company','issue','decision','workspace','worker','reviewer']
    variables = ['-v' + k + '=' + str(UUID(scope[k])) for k in keys]
    variables.append('-vversion=' + str(int(scope['version'])))
    times = [str(int(row['timestamp'])) for row in packet['changes'] if len(row['parents']) == 1]
    need(0 < len(times) <= 256, 'invalid number of commits')
    variables.append('-vtimes=' + ','.join(times))
    sql = Path(__file__).with_name('facts.sql').read_bytes()
    return json.loads(subprocess.check_output([
        'docker','exec','-i',os.environ['DB_CONTAINER'],'psql','-XqAt','-vON_ERROR_STOP=1',
        '-U',os.environ['DB_USER'],'-d',os.environ['DB_NAME'],*variables], input=sql, timeout=25))


def history(path):
    # Repository paths come from the live workspace, never a comment or event parameter.
    need(path.startswith('/') and '..' not in Path(path).parts, 'invalid path')
    raw = subprocess.check_output([
        'docker','exec','-u','node',os.environ['APP_CONTAINER'],'git','--no-replace-objects',
        '-C',path,'-c','core.fsmonitor=false','reflog','--date=raw','--format=%H %gd',
        '-1000','HEAD'], timeout=20, text=True)
    return [(sha,int(ts)) for sha,ts in re.findall(r'^([0-9a-f]{40}) HEAD@\{(\d+) [+-]\d+\}$', raw, re.M)]


def attribute(packet, db, log):
    scope = packet['scope']
    repo = scope['repository']
    need(db['url'] in {prefix+repo+suffix for prefix in ('https://github.com/','git@github.com:')
                       for suffix in ('','.git')}, 'wrong project repository')
    need(all(re.fullmatch('[a-f0-9]{%d}' % length, packet[k]) and packet[k] in db['answer']
             for k,length in [('head',40),('base',40),('diff',64)]), 'decision revision mismatch')
    changes = packet['changes']
    authors, syncs = [], []
    seen = set()
    previous = changes[0]['parents'][0]
    production = previous
    for step in changes:
        sha, ts = step['sha'], step['timestamp']
        need(sha not in seen and step['parents'][0] == previous, 'invalid chain')
        seen.add(sha)
        previous = sha
        if len(step['parents']) == 2:
            need(step['tree'] and step['workflow']['job'] and step['workflow']['run'], 'missing sync')
            production = step['parents'][1]
            syncs.append(step)
            continue
        need(not syncs and len(step['parents']) == 1, 'unsupported history')
        need(log.count((sha,ts)) == 1, 'no unique local transition')
        # Include other agents sharing the worktree before testing the assignee.
        candidates = [w for w in db['windows'] if w['start_at'] < ts+1 and
                      (w['end_at'] is None or ts < w['end_at'])]
        need(len(candidates) == 1, 'ambiguous run window')
        run = candidates[0]
        need(run['agent_id'] == scope['worker'] and run['issue_id'] == scope['issue']
             and run['start_at'] <= ts and run['status'] == 'succeeded' and run['session'] and run['provider'] and run['model'],
             'unconfirmed worker')
        handoffs = [h for h in run['handoffs'] or [] if h['sha'] == sha and h['time'] >= ts]
        need(len(handoffs) == 1, 'no unique immutable handoff')
        authors.append(dict(commit=sha, timestamp=ts, run=run['id'], agent=run['agent_id'],
                            session=run['session'], provider=run['provider'], model=run['model'],
                            handoff=handoffs[0]['id']))
    need(authors and previous == packet['head'] and production == packet['base'], 'incomplete chain')
    need(scope['reviewProvider'] in {'anthropic','openai','google'} and all(a['agent'] != scope['reviewer'] and
         a['provider'] in {'anthropic','openai','google'} and a['provider'].casefold() != scope['reviewProvider'].casefold() for a in authors),
         'reviewer overlap')
    return dict(status='corroborated', scope=scope, decisionRun=db['decisionRun'],
                authors=authors, syncs=syncs, head=previous, base=production, diff=packet['diff'],
                files=packet['files'], editDigest=packet['editDigest'], approval=False)


def process(root, file):
    raw = file.read_bytes()
    key = hashlib.sha256(raw).hexdigest()
    need(file.name == key+'.json', 'unsealed input')
    result = root / 'results' / file.name
    if result.exists():
        return
    packet = json.loads(raw)
    try:
        db = facts(packet)
        evidence = attribute(packet, db, history(db['cwd']))
    except (OSError, ValueError, IndexError, TypeError, KeyError, subprocess.SubprocessError) as exc:
        evidence = dict(status='hold', approval=False, reason=type(exc).__name__)
    temp = result.with_suffix('.tmp')
    temp.write_text(json.dumps(dict(evidence, packet=key), sort_keys=True))
    temp.replace(result)


if __name__ == '__main__':
    # One systemd oneshot, no agent or mutation interface. Historical receipts only.
    for path in sorted((ROOT / 'approved').glob('*.json')):
        if not (ROOT / 'results' / path.name).exists():
            try:
                process(ROOT, path)
            except (ValueError, OSError):
                print('invalid contributor input', flush=True)
