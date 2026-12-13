#!/bin/sh
set -eu

umask 077
container="paperclip-github-scan-${INVOCATION_ID:?}"
if [ "${1:-}" = --cleanup ]; then
  /usr/bin/docker rm -f "$container" >/dev/null 2>&1 || true
  state=$(mktemp "${STATE_DIRECTORY:?}/.status.XXXXXX")
  printf '{"serviceResult":"%s","exitStatus":"%s","finishedAt":"%s"}\n' \
    "${SERVICE_RESULT:-unknown}" "${EXIT_STATUS:-unknown}" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$state"
  mv -f "$state" "$STATE_DIRECTORY/status.json"
  exit 0
fi
report=$(mktemp "${STATE_DIRECTORY:?}/.report.XXXXXX")
trap 'rm -f "$report"' EXIT
status=0
scanner=/release/integrations/github-merge-policy
if [ -n "${ORGANIZATION:-}" ]; then
  set -- "$scanner/scan-organization.mjs" --organization "$ORGANIZATION" "$@"
else
  set -- "$scanner/scan.mjs" --repo "${REPOSITORY:?}" --base-ref "${BASE_REF:?}" \
    --repository-id "${REPOSITORY_ID:?}" --repository-selection "${REPOSITORY_SELECTION:-selected}" "$@"
fi
/usr/bin/docker run --rm --interactive --init --pull never --name "$container" \
  --user 65534:65534 --read-only --cap-drop ALL --security-opt no-new-privileges \
  --memory 384m --pids-limit 256 \
  --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  --env HOME=/tmp --env PATH=/release/bin:/usr/local/bin:/usr/bin:/bin \
  --env GH_NO_UPDATE_NOTIFIER=1 --env GH_PROMPT_DISABLED=1 \
  --mount "type=bind,source=${RELEASE_DIR:?},target=/release,readonly" \
  --entrypoint /usr/local/bin/node "${RUNTIME_IMAGE:?}" "$@" \
  --policy /release/osarh-policy.json --app-id "${APP_ID:?}" --installation-id "${INSTALLATION_ID:?}" \
  --private-key - --evidence-dir /release/evidence \
  < "${CREDENTIALS_DIRECTORY:?}/github-app.pem" > "$report" || status=$?
if [ "$status" -eq 0 ] || [ "$status" -eq 2 ]; then
  test -s "$report"
  mv -f "$report" "$STATE_DIRECTORY/latest.json"
fi
exit "$status"
