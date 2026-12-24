#!/usr/bin/env bash

set -euo pipefail
# The run key is handled below; never let `bash -x` (or an inherited xtrace) print it.
set +x

usage() {
  cat <<'EOF'
Usage:
  scripts/paperclip-issue-update.sh [--issue-id ID] [--status STATUS] [--comment TEXT] [--dry-run]

Reads a multiline markdown comment from stdin when stdin is piped. This preserves
newlines when building the JSON payload for PATCH /api/issues/{issueId}.

Examples:
  scripts/paperclip-issue-update.sh --issue-id "$PAPERCLIP_TASK_ID" --status in_progress <<'MD'
  Investigating formatting

  - Pulled the raw comment body
  - Comparing it with the run transcript
  MD

  scripts/paperclip-issue-update.sh --issue-id "$PAPERCLIP_TASK_ID" --status done --dry-run <<'MD'
  Done

  - Fixed the issue update helper
  MD
EOF
}

# The run key never goes in a command-line argument: it is written to curl's
# stdin as a config line (printf is a shell builtin, so it is not in any argv).
paperclip_auth_config() {
  case "${PAPERCLIP_API_KEY:-}" in
    ""|*[!A-Za-z0-9._~+/=-]*)
      printf 'Missing or invalid PAPERCLIP_API_KEY.\n' >&2
      return 1
      ;;
  esac
  # Ignore SIGPIPE so a curl that exits early cannot change the pipeline status.
  (trap '' PIPE; printf 'header = "Authorization: Bearer %s"\n' "$PAPERCLIP_API_KEY" 2>/dev/null) || true
}

# Mask the run key and any bearer value in text read from stdin. The scheme and
# its token may be separated by nothing at all once control characters are gone.
mask_secrets() {
  local text
  text="$(cat)"
  if [[ -n "${PAPERCLIP_API_KEY:-}" ]]; then
    text="${text//"$PAPERCLIP_API_KEY"/***}"
  fi
  sed -E 's/([Bb]earer)[[:space:]]*[A-Za-z0-9._~+\/=-]+/\1 ***/g' <<<"$text"
}

# Print the API's error message (not the raw response body) from a response
# file: the "error" or "message" string, masked, control characters removed,
# at most 300 characters (control characters removed first, then masked, then cut, so neither a control
# character inside the key nor the cut can hide it from the mask). Prints nothing when the body is not a JSON error.
api_error_message() {
  jq -r '(.error // .message // empty) | if type == "string" then . else tojson end' "$1" 2>/dev/null |
    tr -d '\000-\037\177' | mask_secrets | head -c 300 || true
}

require_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    printf 'Missing required command: %s\n' "$1" >&2
    exit 1
  fi
}

issue_id="${PAPERCLIP_TASK_ID:-}"
status=""
comment_arg=""
dry_run=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --issue-id)
      issue_id="${2:-}"
      shift 2
      ;;
    --status)
      status="${2:-}"
      shift 2
      ;;
    --comment)
      comment_arg="${2:-}"
      shift 2
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -z "$issue_id" ]]; then
  printf 'Missing issue id. Pass --issue-id or set PAPERCLIP_TASK_ID.\n' >&2
  exit 1
fi

comment=""
if [[ -n "$comment_arg" ]]; then
  comment="$comment_arg"
elif [[ ! -t 0 ]]; then
  comment="$(cat)"
fi

require_command jq

payload="$(
  jq -nc \
    --arg status "$status" \
    --arg comment "$comment" \
    '
      (if $status == "" then {} else {status: $status} end) +
      (if $comment == "" then {} else {comment: $comment} end)
    '
)"

# Print only the API's error message, masked, never the raw response body.
print_api_error() {
  local raw="$1" file message
  [[ -n "$raw" ]] || return 0
  file="$(mktemp)"
  printf '%s' "$raw" >"$file"
  message="$(api_error_message "$file")"
  rm -f "$file"
  [[ -n "$message" ]] && printf 'API error: %s\n' "$message" >&2
  return 0
}

if [[ "$dry_run" == "1" ]]; then
  printf '%s\n' "$payload"
  exit 0
fi

if [[ -z "${PAPERCLIP_API_URL:-}" || -z "${PAPERCLIP_API_KEY:-}" || -z "${PAPERCLIP_RUN_ID:-}" ]]; then
  printf 'Missing PAPERCLIP_API_URL, PAPERCLIP_API_KEY, or PAPERCLIP_RUN_ID.\n' >&2
  exit 1
fi

paperclip_auth_config >/dev/null || exit 1

# A successful PATCH always returns the updated issue JSON. An empty body or a
# connection-level failure means the write did NOT land, even when a pipeline
# exit code says otherwise, so verify the response instead of inferring success.
# Two attempts total: the shared heartbeat policy stops a control-plane write
# after two consecutive failures, so the helper must not send a third.
max_attempts=2
attempt=1
while :; do
  http_code=""
  body=""
  set +e
  response="$(
    paperclip_auth_config | curl -q -sS -m 30 -K - -X PATCH \
      "$PAPERCLIP_API_URL/api/issues/$issue_id" \
      -H "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID" \
      -H 'Content-Type: application/json' \
      --data-binary "$payload" \
      -w '\n%{http_code}'
  )"
  curl_exit=$?
  set -e

  if [[ "$curl_exit" -eq 0 ]]; then
    http_code="${response##*$'\n'}"
    body="${response%$'\n'*}"
  fi

  if [[ "$curl_exit" -eq 0 && "$http_code" == 2* ]]; then
    if [[ -z "$body" ]]; then
      printf 'Issue update FAILED: HTTP %s with an empty response body. A real update echoes the issue JSON; treat this write as not saved.\n' "$http_code" >&2
      exit 1
    fi
    if [[ -n "$status" ]]; then
      returned_status="$(jq -r '.status // empty' <<<"$body" 2>/dev/null || true)"
      if [[ "$returned_status" != "$status" ]]; then
        printf 'Issue update FAILED: server echoed status %s instead of requested %s.\n' "${returned_status:-<none>}" "$status" >&2
        exit 1
      fi
    fi
    printf '%s\n' "$body"
    exit 0
  fi

  # 4xx (other than 429) is a definitive rejection; retrying cannot change it.
  if [[ "$curl_exit" -eq 0 && "$http_code" == 4* && "$http_code" != "429" ]]; then
    printf 'Issue update rejected (HTTP %s).\n' "$http_code" >&2
    print_api_error "$body"
    exit 1
  fi

  if (( attempt >= max_attempts )); then
    printf 'Issue update FAILED after %d attempts (curl exit %s, HTTP %s). The status/comment was NOT saved — report this write as failed, do not assume it landed.\n' "$max_attempts" "$curl_exit" "${http_code:-000}" >&2
    print_api_error "$body"
    exit 1
  fi

  printf 'Issue update attempt %d/%d failed (curl exit %s, HTTP %s); retrying...\n' "$attempt" "$max_attempts" "$curl_exit" "${http_code:-000}" >&2
  sleep $((attempt * 2))
  attempt=$((attempt + 1))
done
