"""Private receipt for an already authorized operator doctor call. No dispatch."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from admission import protected, require


def sync_dir(folder):
    fd = os.open(folder, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def private_output(path):
    return os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb')


def publish(folder, name, data):
    temp = folder / (name + '.writing')
    with private_output(temp) as stream:
        stream.write(json.dumps(data, sort_keys=True).encode())
        stream.flush()
        os.fsync(stream.fileno())
    temp.rename(folder / name)
    sync_dir(folder)


def capture(root, approval, expected, manifest_digest, run_authorized, *, binding=None):
    """Call once per approval. An interrupted claim is never replayed."""
    protected(root, True)
    for value in (approval, expected):
        require(re.fullmatch('[0-9a-f]{64}', value), 'invalid operator digest')
    folder = root / approval
    folder.mkdir(mode=0o700)
    sync_dir(root)
    before = manifest_digest()
    require(before == expected, 'preflight drift')
    claim = dict(approval=approval, manifest=before, started=time.time_ns())
    if binding is not None:
        claim['binding'] = binding
    publish(folder, 'claim.json', claim)
    output = folder / 'doctor.log'
    with private_output(output) as stream:
        code = run_authorized(stream)
        stream.flush()
        os.fsync(stream.fileno())
    after = manifest_digest()
    require(re.fullmatch('[0-9a-f]{64}', after), 'invalid readback')
    digest = hashlib.sha256()
    last = b''
    with output.open('rb') as stream:
        for line in stream:
            digest.update(line)
            if line.strip():
                last = line.rstrip(b'\r\n')
    exact = last == b'doctor: all checks passed'
    result = dict(approval=approval, before=before, after=after, finished=time.time_ns(),
                  exitCode=code, logSha256=digest.hexdigest(),
                  verdict='pass' if type(code) is int and code == 0 and exact and after == expected else 'hold')
    publish(folder, 'process.json', result)
    os.link(folder / 'process.json', folder / 'terminal.json')
    sync_dir(folder)
    return result


def trusted_path(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    require(kind(info.st_mode) and info.st_uid == os.geteuid()
            and not info.st_mode & 0o022, 'unsafe operator path')


def operator_capture(approval, expected, *, target=None):
    """For an authorized local operator only. No agent route or arbitrary commands."""
    import subprocess
    import tempfile
    require(os.geteuid() == 0, 'operator required')
    base = Path('/srv/buildfarm')
    root = Path('/var/lib/paperclip-doctor-receipts')

    def digest():
        for directory in (base.parent, base, base / 'tools', base / 'state'):
            trusted_path(directory, directory=True)
        trusted_path(base / 'tools/bf')
        manifest = base / 'state/deployed.manifest'
        trusted_path(manifest)
        return hashlib.sha256(manifest.read_bytes()).hexdigest()

    def run(output):
        # The stock tools expand HOME and SSH_CLIENT under set -u. Keep
        # operator credentials out of the synthetic SSH and Git fixtures.
        with tempfile.TemporaryDirectory() as home:
            env = dict(PATH='/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
                       HOME=home, SSH_CLIENT='local-health',
                       LC_ALL='C.UTF-8', USER='root', LOGNAME='root')
            return subprocess.run(
                [str(base / 'tools/bf'), 'doctor'], cwd=base, stdin=subprocess.DEVNULL,
                stdout=output, stderr=subprocess.STDOUT, check=False, env=env,
            ).returncode

    binding = None
    if target is not None:
        from doctor_recovery import bind
        binding = bind(target)
        require(target['approval'] == approval and target['manifest'] == expected, 'scope mismatch')
    return capture(root, approval, expected, digest, run, binding=binding)
