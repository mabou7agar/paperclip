# Run as the configured application UID. Never import worktree config or hooks.
set -eu
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_NO_REPLACE_OBJECTS=1
export GIT_ALLOW_PROTOCOL='' GIT_TERMINAL_PROMPT=0 LC_ALL=C
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.commitGraph GIT_CONFIG_VALUE_0=false
test ! -e "$1/.git/objects/info/alternates"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
git init -q --bare --template= "$tmp/repo"
cd "$tmp/repo"
export GIT_ALTERNATE_OBJECT_DIRECTORIES="$1/.git/objects"
base=$2
head=$3
git merge-base --is-ancestor "$base" "$head"
# No intermediate history. Match the receiver's independent canonical digest.
git diff --no-ext-diff --no-textconv --no-renames --full-index --binary "$base" "$head" -- > "$tmp/diff"
test "$(sha256sum "$tmp/diff" | cut -d' ' -f1)" = "$4"
for rev in "$base" "$head"; do
    echo "$rev"
    git rev-list --objects --no-object-names "$rev^{tree}"
done > "$tmp/objects"
sort -u "$tmp/objects" > "$tmp/unique"
git pack-objects --no-reuse-delta --threads=2 --stdout < "$tmp/unique"
