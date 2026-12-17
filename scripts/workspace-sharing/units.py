"""Generate systemd units for an already populated private Btrfs loop image."""
from pathlib import Path
import argparse
import re
import subprocess


def mount_name(path):
    return subprocess.check_output(['systemd-escape','--path','--suffix=mount',str(path)],text=True).strip()


def units(home, root, uid):
    for path in (home,root):
        if not re.fullmatch('/[a-zA-Z0-9._/-]+',str(path)) or '..' in path.parts or path == Path('/'):
            raise ValueError('invalid absolute path')
    if home.is_relative_to(root) or root.is_relative_to(home) or uid <= 0:
        raise ValueError('use disjoint paths and an unprivileged owner')
    volume = mount_name(home/'mount')
    tree = mount_name(root)
    yield volume, f"""[Unit]
Description=Private copy-on-write workspace store
Before=docker.service

[Mount]
What={home}/store.raw
Where={home}/mount
Type=btrfs
Options=loop,nosuid,nodev,noatime,compress=zstd:2,max_inline=0
"""
    yield tree, f"""[Unit]
Description=Expose isolated working directories to the project
Requires={volume}
After={volume}
Before=docker.service

[Mount]
What={home}/mount/tasks
Where={root}
Type=none
Options=bind

[Install]
WantedBy=multi-user.target
"""
    yield 'workspace-share.service', f"""[Unit]
Description=Share byte-identical extents in isolated task directories
Requires={tree}
After={tree}
ConditionPathIsMountPoint={root}

[Service]
Type=oneshot
User={uid}
Group={uid}
UMask=0077
StateDirectory=workspace-share
StateDirectoryMode=0700
RuntimeDirectory=workspace-share
BindPaths={root}:/run/workspace-share/tasks
ExecStart=/usr/bin/python3 -B {home}/share.py /run/workspace-share/tasks /var/lib/workspace-share
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/run/workspace-share
PrivateNetwork=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectHome=yes
MemoryMax=768M
Nice=18
IOSchedulingClass=idle
CPUQuota=70%
TimeoutStartSec=3h
"""
    yield 'workspace-share.timer', """[Unit]
Description=Incremental workspace storage sharing

[Timer]
OnBootSec=15min
OnUnitInactiveSec=6h
Unit=workspace-share.service

[Install]
WantedBy=timers.target
"""


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('home',type=Path)
    parser.add_argument('project_worktrees',type=Path)
    parser.add_argument('uid',type=int)
    args = parser.parse_args()
    for name,content in units(args.home,args.project_worktrees,args.uid):
        with Path(name).open('x') as unit:
            unit.write(content)
