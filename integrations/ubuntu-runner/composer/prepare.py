"""Operator-only, event-driven Composer preparation for the Ubuntu integration."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import signal
import subprocess
import sys

ROOT = Path('/srv/buildfarm')
STATE = Path('/var/lib/paperclip-composer')
BF = ROOT / 'tools/bf'
DEPS = ROOT / 'tools/bf-deps'


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def run(*args, timeout=60, **env):
    return subprocess.check_output(args, timeout=timeout, text=True, stdin=subprocess.DEVNULL,
                                   env=dict(PATH='/usr/sbin:/usr/bin:/sbin:/bin', HOME='/root',
                                            LC_ALL='C', **env)).strip()


def verify_source(source):
    # Private immutable operator staging only. Never read an agent workspace.
    check(source.is_dir() and not source.is_symlink(), 'invalid staging root')
    paths = [source / 'composer.json', source / 'composer.lock']
    packages = source / 'packages'
    check(set(p.name for p in source.iterdir()) <= {'composer.json','composer.lock','packages'},
          'only dependency inputs allowed')
    check(not packages.is_symlink(), 'linked packages')
    if packages.exists():
        check(packages.is_dir(), 'invalid packages')
        for p in packages.rglob('*'):
            check(not p.is_symlink(), 'linked package')
            if not p.is_dir():
                paths.append(p)
    manifest = {}
    for path in sorted(paths):
        name = str(path.relative_to(source))
        check(re.fullmatch(r'[a-zA-Z0-9_@+./-]+', name) and not path.is_symlink()
              and path.is_file(), 'invalid input')
        manifest[name] = digest(path.read_bytes())
    return digest(json.dumps(manifest, sort_keys=True).encode())


def installed(entry, lock):
    metadata = entry / 'composer/installed.json'
    check(not entry.is_symlink() and not metadata.parent.is_symlink()
          and not metadata.is_symlink() and metadata.is_file(), 'unsafe installed metadata')
    raw = metadata.read_bytes()
    def identities(packages):
        return sorted((p['name'], p['version'], (p.get('source') or {}).get('reference'),
                       (p.get('dist') or {}).get('reference')) for p in packages)
    wanted = identities(lock['packages'] + lock['packages-dev'])
    check(wanted and identities(json.loads(raw)['packages']) == wanted, 'package mismatch')
    return dict(packages=len(wanted), installedSha256=digest(raw))


def sync_directory(directory):
    fd = os.open(directory, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def record(path, data):
    with path.open('x') as stream:
        json.dump(data, stream, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())
    sync_directory(path.parent)


def build(project, source, image, key, network):
    run(BF, 'heavy', '--', sys.executable, '-IB', str(Path(__file__).resolve()),
        'build', project, source, image, key, network, BF_HEAVY_LABEL='composer=' + key[:12],
        BF_HEAVY_WAIT='120', timeout=None)


def diagnostic(*fields):
    # Logging must never determine the outcome of resource settlement.
    try:
        print(*fields, file=sys.stderr, flush=True)
    except (OSError, ValueError, RuntimeError):
        pass


def reconcile_network(network):
    while True:
        diagnostic('Capacity held for network reconciliation', network, os.getpid())
        signal.sigwait({signal.SIGUSR1})
        try:
            if network not in run('docker', 'network', 'ls', '--format', '{{.Name}}').splitlines():
                return
        except (OSError, subprocess.SubprocessError):
            continue


def admitted_build(project, source, image, key, network):
    try:
        run(BF, 'netcreate', network, 'paperclip.composer=' + key, timeout=None)
    except (OSError, subprocess.SubprocessError):
        reconcile_network(network)
        raise
    try:
        run(DEPS, 'build', project, 'vendor', key, source, image, network,
            BF_HEAVY_SLICE=os.environ['BF_HEAVY_SLICE'], BF_DEPS_BUILD_WAIT='120',
            BF_DEPS_BUILD_TIMEOUT='900', timeout=None)
    finally:
        # A private Docker network cannot be removed with active endpoints.
        # Keep bf heavy alive if the daemon cannot confirm teardown.
        try:
            run('docker', 'network', 'rm', network)
        except (OSError, subprocess.SubprocessError):
            reconcile_network(network)
            raise


def reconcile_container(cid):
    # Still inside bf heavy. Never retry a command or return capacity on a timer.
    # Operator signals only after resolving a daemon outage or removing this CID.
    while True:
        diagnostic('Capacity held for operator reconciliation', cid, os.getpid())
        signal.sigwait({signal.SIGUSR1})
        try:
            if not run('docker', 'ps', '-aq', '--filter', 'id=' + cid, timeout=10):
                return
        except (OSError, subprocess.SubprocessError):
            continue


def remove_container(cid):
    try:
        run('docker', 'rm', '-fv', cid, timeout=25)
    except (OSError, subprocess.SubprocessError):
        pass
    try:
        if not run('docker', 'ps', '-aq', '--filter', 'id=' + cid, timeout=10):
            return
    except (OSError, subprocess.SubprocessError):
        pass
    reconcile_container(cid)
    raise ValueError('container cleanup required reconciliation')


def validate_container(source, image_id, name):
    # Inside bf heavy. Create only; no process starts on an ambiguous create.
    # Check the actual extensions, ignoring config.platform. No project code or network.
    cmd = ['docker', 'create', '--name', name, '--label', 'paperclip.validation=' + name,
           '--cpus=1', '--pull=never', '--network=none', '--read-only',
           '--cap-drop=ALL', '--security-opt=no-new-privileges', '--memory=512m',
           '--pids-limit=64', '--tmpfs=/tmp:rw,nosuid,nodev,size=64m', '-e', 'HOME=/tmp',
           '-v', str(source) + ':/app:ro', '-w', '/app', '--entrypoint=/usr/bin/timeout', image_id,
           '-k', '5', '60', '/bin/sh',
           '-ec', 'php -r \'echo PHP_VERSION, PHP_EOL;\'; exec composer --no-plugins '
                  '--no-scripts --no-interaction check-platform-reqs --lock --format=json']
    if os.environ.get('BF_HEAVY_SLICE'):
        cmd.insert(2, '--cgroup-parent=' + os.environ['BF_HEAVY_SLICE'])
    cid = run(*cmd, timeout=25)
    check(re.fullmatch('[0-9a-f]{64}', cid), 'ambiguous container creation')
    try:
        output = run('docker', 'start', '-a', cid, timeout=80)
        status = run('docker', 'inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}',
                     cid, timeout=10)
        check(status == 'exited 0', 'platform command failed')
    finally:
        remove_container(cid)
    return output


def platform(source, image_id, name):
    result = run(BF, 'heavy', '--', sys.executable, '-IB', str(Path(__file__).resolve()),
                 'validate', source, image_id, name, BF_HEAVY_WAIT='120',
                 BF_HEAVY_LABEL=name, timeout=None)
    version, requirements = result.split('\n', 1)
    checks = json.loads(requirements)
    check(re.fullmatch(r'\d+\.\d+\.\d+.*', version) and checks and
          all(c['status'] == 'success' for c in checks), 'platform mismatch')
    return dict(php=version, requirements={c['name']: c['version'] for c in checks})


def prepare(project, source, revision, expected, state):
    check(re.fullmatch('[a-z0-9][a-z0-9-]{0,31}', project) and
          re.fullmatch('[0-9a-f]{40}', revision), 'invalid scope')
    check(verify_source(source) == expected, 'source mismatch')
    config = (ROOT / 'projects' / project / 'project.env').read_text()
    images = re.findall(r'^BF_TEST_IMAGE=([a-zA-Z0-9./:_-]+)$', config, re.M)
    check(len(images) == 1 and images[0][0].isalnum(), 'invalid project image')
    image = images[0]
    def image_id():
        return run('docker', 'image', 'inspect', '--format', '{{.Id}}', image)
    pinned = image_id()
    key = run(DEPS, 'key', 'vendor', source, image)
    check(re.fullmatch('[0-9a-f]{64}', key), 'invalid key')
    entry = ROOT / 'cache' / project / 'vendor' / key
    marker = entry.with_suffix('.ok')
    ledger = state / 'receipts' / project / key
    ledger.mkdir(mode=0o700, parents=True, exist_ok=True)
    for directory in (state, ledger.parent.parent, ledger.parent):
        sync_directory(directory)
    with (ledger / 'lock').open('a') as mutex:
        fcntl.flock(mutex, fcntl.LOCK_EX | fcntl.LOCK_NB)
        receipt = ledger / 'ready.json'
        if receipt.exists():
            prior = json.loads(receipt.read_bytes())
            check(prior['imageId'] == pinned, 'image drift')
        raw = (source / 'composer.lock').read_bytes()
        lock = json.loads(raw)
        check(not (ledger / 'attempt').exists() and not (ledger / 'validation').exists(),
              'unsettled preparation requires reconciliation')
        if not marker.is_file():
            check(not entry.exists(), 'incomplete cache')
            # A failed/ambiguous attempt cannot be retried by another task or restart.
            claim = ledger / 'attempt'
            if receipt.exists():
                receipt.rename(ledger / ('evicted-' + secrets.token_hex(16) + '.json'))
            network = 'bfrun-composer-' + secrets.token_hex(12)
            record(claim, dict(revision=revision, network=network, imageId=pinned))
            build(project, source, image, key, network)
        check(not marker.is_symlink() and marker.is_file(), 'missing publication')
        metadata = installed(entry, lock)
        evidence = dict(project=project, key=key, image=image, imageId=pinned,
                        inputs=expected, lockSha256=digest(raw), **metadata)
        if receipt.exists():
            check(all(prior[k] == v for k, v in evidence.items()), 'receipt drift')
            return dict(prior, revision=revision, reused=True)
        name = 'pc-validation-' + secrets.token_hex(16)
        record(ledger / 'validation', dict(revision=revision, imageId=pinned, container=name))
        evidence.update(platform(source, pinned, name), validationContainer=name)
        check(image_id() == pinned and verify_source(source) == expected and marker.is_file()
              and installed(entry, lock) == metadata, 'inputs changed')
        temp = ledger / 'ready.tmp'
        record(temp, evidence)
        temp.replace(receipt)
        sync_directory(ledger)
        for name in ('attempt', 'validation'):
            (ledger / name).unlink(missing_ok=True)
        sync_directory(ledger)
        return dict(evidence, revision=revision, reused=False)


def process(project, revision, expected):
    check(re.fullmatch('[0-9a-f]{64}', expected), 'bad manifest')
    with (ROOT / 'state/deploy.gate').open() as gate, (ROOT / 'state/deploy.lock').open() as lock:
        for handle in (gate, lock):
            fcntl.flock(handle, fcntl.LOCK_SH | fcntl.LOCK_NB)
        gate.close()
        return prepare(project, STATE / 'inputs' / expected, revision, expected, STATE)


def consume(state):
    # Only the operator writes here. Remove each event from the inbox BEFORE work.
    for event in sorted((state / 'inbox').iterdir()):
        if (not re.fullmatch('[a-f0-9]{64}', event.name) or event.is_symlink()
                or not event.is_file()):
            quarantine = state / 'quarantine'
            quarantine.mkdir(exist_ok=True)
            sync_directory(state)
            token = secrets.token_hex(16)
            event.rename(quarantine / token)
            sync_directory(quarantine)
            sync_directory(event.parent)
            diagnostic('invalid event quarantined', token)
            continue
        job = state / 'jobs' / event.name
        request = job / 'request'
        if job.exists():
            sync_directory(job.parent)
            if (not request.is_symlink() and request.is_file()
                    and request.read_bytes() == event.read_bytes()
                    and digest(request.read_bytes()) == job.name):
                with request.open('rb') as saved:
                    os.fsync(saved.fileno())
                sync_directory(job)
                event.unlink()
            else:
                # A prior claim is ambiguous. Preserve the entire envelope, never dispatch.
                token = secrets.token_hex(16)
                with (job / ('orphan-' + token)).open('xb') as orphan:
                    orphan.write(event.read_bytes())
                    orphan.flush()
                    os.fsync(orphan.fileno())
                sync_directory(job)
                if not (job / 'hold.json').exists():
                    record(job / 'hold.json', dict(error='ClaimMismatch'))
                event.unlink()
            sync_directory(event.parent)
            continue
        job.mkdir()
        sync_directory(job.parent)
        # Preserve the inbox copy until the exact request is durable.
        raw = event.read_bytes()
        with request.open('xb') as envelope:
            envelope.write(raw)
            envelope.flush()
            os.fsync(envelope.fileno())
        sync_directory(job)
        event.unlink()
        sync_directory(event.parent)
        try:
            raw = request.read_bytes()
            check(digest(raw) == job.name, 'event hash mismatch')
            result = process(**json.loads(raw))
            record(job / 'evidence.tmp', result)
            (job / 'evidence.tmp').rename(job / 'ready.json')
            sync_directory(job)
        except Exception as error:
            record(job / 'hold.json', dict(error=type(error).__name__))
            if (job / 'ready.json').exists():
                (job / 'ready.json').rename(job / 'disputed.json')
                sync_directory(job)
            diagnostic('held', job.name, type(error).__name__)


if __name__ == '__main__':
    os.umask(0o077)
    check(os.geteuid() == 0, 'operator only')
    if len(sys.argv) == 7 and sys.argv[1] == 'build':
        check(os.environ.get('BF_HEAVY_SLICE'), 'requires heavy admission')
        signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGUSR1})
        admitted_build(*sys.argv[2:])
    elif len(sys.argv) == 5 and sys.argv[1] == 'validate':
        check(os.environ.get('BF_HEAVY_SLICE'), 'requires heavy admission')
        signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGUSR1})
        print(validate_container(*sys.argv[2:]))
    else:
        check(len(sys.argv) == 1, 'unexpected arguments')
        consume(STATE)
