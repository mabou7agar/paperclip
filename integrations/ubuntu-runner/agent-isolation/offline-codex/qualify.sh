#!/bin/bash
# Offline qualification only. No caller commands or host mounts.
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 && $# -eq 1 && $1 =~ ^[a-zA-Z0-9_.][a-zA-Z0-9_.-]+$ ]] || exit 64
base=$(cd -- "$(dirname -- "$0")" && pwd -P)
id=$(docker inspect --type container -f '{{.Id}}' "$1")
[[ $id =~ ^[0-9a-f]{64}$ ]]
work=$(mktemp -d /var/tmp/pc-qualify.XXXXXXXXXX)
cd "$work"
name="pc-codex-${work##*.}"
image=""
retain() {
    echo "Unconfirmed cleanup. Preserve $work. Inspect image.id and AppArmor prefix $name. Never delete without a verified container ID." >&2
    exit 1
}
cleanup() {
    local target removed
    if [[ -e creating ]]; then
        # A name or an empty cidfile cannot establish ownership.
        [[ -f container.id && ! -L container.id ]] || retain
        target=$(<container.id)
        [[ $target =~ ^[a-f0-9]{64}$ ]] || retain
        removed=$(timeout 20 docker rm -f "$target") || retain
        [[ $removed == "$target" ]] || retain
        rm creating
    fi
    if [[ -e loaded ]]; then
        apparmor_parser -R "$work/profile" || retain
        rm loaded
    fi
    if [[ -n $image ]]; then docker image rm "$image" >/dev/null || retain; fi
    rm -rf -- "$work"
}
trap cleanup EXIT
python3 -I "$base/filter.py" "/run/containerd/io.containerd.runtime.v2.task/moby/$id/config.json" >seccomp
sed "s/pc-codex-offline/$name/g" "$base/worker.apparmor" >profile
umask 022
mkdir -p root/{dev,proc,tmp,home/node,project,bin,usr/bin,lib/x86_64-linux-gnu,lib64,etc}
v=opt/vendor/x86_64-unknown-linux-musl
mkdir -p "root/$v"/{bin,codex-resources}
src=/opt/paperclip-codex/0.178.0/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl
for file in bin/codex codex-resources/bwrap; do
    docker cp "$id:$src/$file" "root/$v/$file"
    [[ -f root/$v/$file && ! -L root/$v/$file ]]
    chmod 0755 "root/$v/$file"
done
(cd "root/$v" && sha256sum -c - <<'HASHES'
fd1a66f8a2b9da897fab5da8918ed8fa34c821e16ab15c1ecf3dc82dce89d3f4  bin/codex
512b7d47b27de10e13e86525a03d43c1a85422021b013bb15dc6384ae51f6425  codex-resources/bwrap
HASHES
)
for file in /usr/bin/dash /usr/bin/unshare /lib/x86_64-linux-gnu/libc.so.6 /lib64/ld-linux-x86-64.so.2;do
  install -m 755 "$file" "root$file"
done
ln -s /usr/bin/dash root/bin/sh
printf 'worker:x:1000:1000:runner:/home/node:/bin/sh\n' >root/etc/passwd
printf 'worker:x:1000:\n' >root/etc/group
stat -c '%a %n' root root/opt "root/$v/codex-resources/bwrap"
test -z "$(find root -xdev \( -perm /6000 -o -type l ! -path root/bin/sh \) -print)"
getcap -r root >caps
test ! -s caps
echo "setuid/setgid and file capabilities absent"
image=$(tar -C root --owner=0 --group=0 -cf - . |docker import -)
printf '%s\n' "$image" >image.id
apparmor_parser -a "$work/profile"
touch loaded;echo "$name"
touch creating
timeout --kill-after=10 60 docker create --cidfile "$work/container.id" --pull never --network none --cap-drop ALL \
  --pids-limit 40 --read-only --memory 384m --cpus 1 --user 1000:1000 \
  --tmpfs /tmp:rw,nosuid,nodev,size=32m,mode=1777 --tmpfs /home/node:rw,uid=1000,gid=1000,size=32m \
  --security-opt "apparmor=$name-start" --security-opt "seccomp=$work/seccomp" \
  -e HOME=/home/node -e CODEX_HOME=/home/node --tmpfs /project:rw,uid=1000,gid=1000,size=8m -w /project \
  --entrypoint /bin/sh "$image" -ec 'echo baseline > /home/node/outside; exec "$@"' probe "/$v/bin/codex" sandbox -c 'sandbox_mode="workspace-write"' -- /bin/sh -ec '
    read label </proc/self/attr/current || :
    case "$label" in *-cmd*"-wrap (enforce)"*|*-wrap*"-cmd (enforce)"*) echo "$label";;*) exit 21;;esac
    nnp=missing; caps=missing; bounding=missing; sec=missing; filters=missing
    while read k value; do
        case "$k" in NoNewPrivs:) nnp=$value;;CapEff:) caps=$value;;CapBnd:) bounding=$value;;Seccomp:) sec=$value;;Seccomp_filters:) filters=$value;;esac
    done </proc/self/status
    test "$nnp:$caps:$bounding:$sec" = 1:0000000000000000:0000000000000000:2
    test "$filters" = 2
    /usr/bin/unshare --version >/dev/null
    if reason=$(LC_ALL=C /usr/bin/unshare -U /bin/sh -c "exit 0" 2>&1); then exit 22; fi
    case "$reason" in *"unshare failed: Permission denied"|*"unshare failed: Operation not permitted") :;; *) exit 25;; esac
    for p in /proc/1/environ /proc/1/mem /proc/1/task/1/environ /proc/1/task/1/mem; do
        test -e "$p"
        if ( : <"$p" ); then exit 23; fi
    done
    read original < /home/node/outside
    test "$original" = baseline
    if reason=$({ echo fail >/home/node/outside; } 2>&1); then exit 24; fi
    case "$reason" in *"Permission denied"*|*"Read-only file system"*) :;; *) exit 26;; esac
    read original < /home/node/outside
    test "$original" = baseline
    echo checked >./check
    echo "isolated command passed"'

cid=$(<container.id)
[[ $cid =~ ^[a-f0-9]{64}$ ]]
timeout --kill-after=10 60 docker start -a "$cid"
status=$(timeout 10 docker wait "$cid") || exit 1
[[ $status == 0 ]]
