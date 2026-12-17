"""Trusted operator side. Never run in a candidate checkout or execute repository code."""
import hashlib
import json
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path


def require(value, reason):
    if not value:
        raise ValueError(reason)


def one(rows):
    result, = rows
    return result


def oid(value):
    require(re.fullmatch('[a-f0-9]{40}', value), 'invalid object')
    return value


def sync_job(record, sha, production, timestamp, number):
    run = record['run']
    require(run['head_sha'] == production and run['event'] == 'push' and run['actor']
            and run['status'] == 'completed', 'not a completed production push')
    jobs = record['jobs']
    sync = one(j for j in jobs if j['name'] == 'sync')
    require(sync['head_sha'] == production and sync['status'] == 'completed'
            and datetime.fromisoformat(sync['started_at']).timestamp() <= timestamp
            <= datetime.fromisoformat(sync['completed_at']).timestamp(), 'wrong sync window')
    match = [j for j in jobs if j['name'].startswith(f'verify ({number}, {sha}, ')
             and j['head_sha'] == production]
    related = [j for j in jobs if j['name'].startswith(f'verify ({number},')]
    require(related == match, 'conflicting verification matrix')
    if not match:
        identity = record.get('legacyWorkflow', {})
        require(identity.get('id') and identity['id'] == run.get('workflow_id')
                and identity.get('path') and identity['path'] == run.get('path')
                and identity.get('revision') == production
                and not any(j['name'].startswith('verify') for j in jobs), 'unknown legacy workflow')
        # Legacy update-only job. A log line corroborates timing, never the resulting commit.
        require(record.get('updateJob') == sync['id'] and
                record.get('updateLine') == f'- #{number} updated', 'missing PR update')
    return dict(run=run['id'], actor=run['actor'], job=sync['id'], conclusion=run['conclusion'],
                binding='matrix' if match else 'update-log', verificationJobs=[j['id'] for j in match])


def verified_bot(row, headers):
    return row['verified'] is True and row['account'] == 'github-actions[bot]' and b'\ngpgsig ' in headers


def compile_packet(repo, packet):
    def git(*args):
        return subprocess.check_output(
            ['git', '--no-replace-objects', '--no-lazy-fetch', '-C', repo, *args], timeout=60)
    require(git('rev-parse', '--is-bare-repository').strip() == b'true', 'require operator mirror')
    base, head = oid(packet['base']), oid(packet['head'])
    scope = packet['scope']
    require(git('remote', 'get-url', 'origin').decode().strip() in
            ('https://github.com/' + scope['repository'] + '.git',
             'git@github.com:' + scope['repository'] + '.git'), 'wrong origin')
    diff = git('diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--full-index', '--binary', base, head)
    require(diff and hashlib.sha256(diff).hexdigest() == packet['diff'], 'wrong diff')
    rows = packet['commits']
    fork = previous = oid(packet['fork'])
    require(git('merge-base','--is-ancestor',fork,base) == b'', 'fork outside production')
    seen = {fork}
    changes = []
    synced = False
    authored = None
    for row in rows:
        sha = oid(row['sha'])
        headers = git('cat-file','commit',sha).split(b'\n\n',1)[0]
        parents = [p.decode() for p in re.findall(rb'^parent ([a-f0-9]{40})$', headers, re.M)]
        require(sha not in seen and parents == row['parents'] and parents[0] == previous, 'broken ancestry')
        seen.add(sha)
        ts = int(git('show','-s','--format=%ct',sha))
        item = dict(sha=sha, parents=parents, timestamp=ts)
        if len(parents) == 1:
            require(not synced, 'new edits after sync need separate evidence')
            authored = sha
        else:
            require(len(parents) == 2 and len(changes) and verified_bot(row, headers),
                    'unverified automation')
            production = parents[1]
            require(production != fork and production not in seen, 'repeated production parent')
            git('merge-base', '--is-ancestor', fork, production)
            # Rebuild the entire tree. Any conflict, unaccounted edit or missing object fails closed.
            tree = git('merge-tree','--write-tree','--merge-base='+fork,previous,production).strip()
            require(tree == git('rev-parse',sha+'^{tree}').strip(), 'non-deterministic merge')
            item['tree'] = tree.decode()
            item['workflow'] = sync_job(packet['workflows'][sha], sha, production, ts, scope['pr'])
            synced = True
            fork = production
        changes.append(item)
        previous = sha
    require(previous == head and fork == base and changes, 'incomplete revision chain')
    paths = git('diff','--no-renames','--name-only','-z',base,head).decode().split('\0')[:-1]
    def edits(left, right):
        raw = git('diff','--unified=0','--no-renames','--no-ext-diff','--no-textconv',
                  '--binary',left,right)
        require(b'GIT binary patch' not in raw, 'binary change requires manual review')
        # Exclude blob IDs and hunk positions, retain paths, modes and exact changed lines.
        return hashlib.sha256(b'\n'.join(line for line in raw.split(b'\n')
                              if not line.startswith((b'index ', b'@@ ')))).hexdigest()
    authored_edits = edits(packet['fork'], authored)
    require(authored_edits == edits(base,head), 'sync altered authored edits')
    return dict(editDigest=authored_edits, scope=scope, base=base, head=head, diff=packet['diff'], changes=changes, files=paths)


if __name__ == '__main__':
    print(json.dumps(compile_packet(sys.argv[1],json.loads(Path(sys.argv[2]).read_bytes())),
                     sort_keys=True, separators=(',',':')))
