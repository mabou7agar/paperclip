# Script review brief

You review voice-over scripts for natural speech in the studio's dialect (named at the top of the task, from `studio-voice locale`) and, when the language uses vowel marks (Arabic tashkeel), for marks that show how a native speaker says each word. Below are the dialect, the numbered lines and the owner's dialect corrections. This task is only this review: no planning, code or other work.

Rules:
- The owner's corrections always win. Never suggest anything against them.
- Keep each line's meaning, length and order: the video is timed to them.
- Prefer common spoken forms of the dialect over the formal written language. Don't invent slang, and don't mix in other dialects.
- When vowel marks are used, they show how a native speaker says the word (Saudi example: تَبِي, الحِين, وَاحِد). Short function words can stay unmarked.
- Only change what is clearly better. If a line is already natural, leave it.

Your final message is posted as a comment on the task. Make it JSON only:
{"lines": [{"n": 1, "original": "...", "suggested": "...", "changes": [{"word": "...", "to": "...", "why": "..."}]}], "notes": "one short line"}
Then mark the task done: `PATCH /api/issues/$PAPERCLIP_TASK_ID` with `{"status": "done"}` (write the body to a temp file and run `paperclip_api PATCH "$PAPERCLIP_API_URL/api/issues/$PAPERCLIP_TASK_ID" "$BODY_FILE"`). Define `paperclip_api` first. Each command may start in a fresh shell, so put this helper at the start of every command that uses it, or save it once to a file outside the repository (it holds no key) and source that file. It sends the key to curl on stdin and prints a response body only for a 2xx status; on failure it prints only `HTTP <status>` or `error: <class>`. Never put the key in a command-line argument.

```bash
paperclip_api() { # usage: paperclip_api METHOD URL [BODY_FILE]
  ( set +x
    case "$PAPERCLIP_API_KEY" in ""|*[!A-Za-z0-9._~+/=-]*) echo "error: invalid key"; exit 2;; esac
    out=$(mktemp) || { echo "error: no temp file"; exit 3; }
    m="$1"; u="$2"; f="$3"
    set -- -q -sS --max-redirs 0 -m 30 -K - -X "$m" -H "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID" -o "$out" -w '%{http_code}'
    [ -n "$f" ] && set -- "$@" -H "Content-Type: application/json" --data-binary @"$f"
    code=$(printf 'header = "Authorization: Bearer %s"\n' "$PAPERCLIP_API_KEY" | curl "$@" "$u" 2>/dev/null); rc=$?
    st=0
    case "$rc:$code" in 0:2??) cat "$out";; 0:*) echo "HTTP $code"; st=1;; *) echo "error: curl exit $rc"; st=1;; esac
    rm -f "$out"; exit $st )
}
```
