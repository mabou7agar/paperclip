import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Agents copy the examples in skills, adapter prompts and agent docs. An example that writes the run key
// in a command line (`-H "Authorization: Bearer $PAPERCLIP_API_KEY"`) puts the key in the process list and
// in any trace or error a failing script prints. The key goes to curl's stdin instead (see the
// `paperclip_api` helper in skills/paperclip/SKILL.md).

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Directories whose files teach agents how to call the API. skills-releases/ is frozen history and is not scanned. */
const SCANNED_ROOTS = [
  "skills",
  ".agents/skills",
  "doc",
  "integrations",
  "packages/adapters",
  "packages/skills-catalog",
  "packages/kv-demo-mcp-server",
  "server/src/services",
];

/** Files inside the scanned roots that may keep the pattern, by name, and why. Nothing else may. */
const EXCLUDED: Record<string, string> = {
  "skills/paperclip/scripts/submit-agent-commentary.mjs": "sends the key with fetch, not on a command line",
};

// Not scanned, because they sit outside the roots above and were left alone on purpose (OSA-1118):
// skills-releases/ (frozen history), server/src/__tests__/cursor-local-adapter.test.ts,
// tests/hiring-ai-connections/hiring.live.spec.ts,
// packages/paperclip-runner/docs/design/standalone-thin-paperclip-adapter.md,
// scripts/smoke/hermes-gateway-e2e.sh, scripts/smoke/hermes-gateway-join.sh.
// packages/adapter-utils/src/acpx-engine/execute.ts was fixed by OSA-1114 and is outside the roots as well.

const SKIPPED_DIRS = new Set(["node_modules", "dist", ".git", "coverage"]);
const TEXT_EXTENSIONS = new Set([".md", ".mdx", ".ts", ".tsx", ".mjs", ".js", ".sh", ".json", ".txt", ".yaml", ".yml"]);

// Variables whose value is a credential the examples must not put in an argument: the run key, the board key
// (`board_curl` in doc/MCP-*.md) and the Cloudflare token (`cf_curl` in .agents/skills/paperclip-page/README.md).
const KEY_VARIABLES = "(?:PAPERCLIP_API_KEY|BOARD_API_KEY|CF_API_TOKEN)";

// The unsafe form: a bearer header whose value is one of those variables, in any quoting or brace style.
const UNSAFE_KEY_EXAMPLE = new RegExp(`Bearer\\s+\\$\\{?${KEY_VARIABLES}\\b`);

function listFiles(relativeDir: string): string[] {
  const absolute = path.join(repoRoot, relativeDir);
  if (!fs.existsSync(absolute)) return [];
  const result: string[] = [];
  for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
    const relative = path.posix.join(relativeDir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) result.push(...listFiles(relative));
    } else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name))) {
      result.push(relative);
    }
  }
  return result;
}

function findUnsafeKeyExamples(files: string[], read: (file: string) => string): string[] {
  const hits: string[] = [];
  for (const file of files) {
    if (file in EXCLUDED) continue;
    read(file).split("\n").forEach((line, index) => {
      if (UNSAFE_KEY_EXAMPLE.test(line)) hits.push(`${file}:${index + 1}`);
    });
  }
  return hits;
}

// A line that expands the key into curl's stdin config must run with shell tracing off, or `set -x` prints the key.
const STDIN_KEY_LINE = new RegExp(`Bearer %s.*\\$${KEY_VARIABLES}`);
const TRACE_OFF = /\bset \+x\b/;

function findTracedKeyExpansions(files: string[], read: (file: string) => string): string[] {
  const hits: string[] = [];
  for (const file of files) {
    if (file in EXCLUDED) continue;
    const lines = read(file).split("\n");
    // A script that turns tracing off for the whole file (a top-level `set +x`) is covered.
    const wholeFileOff = file.endsWith(".sh") && lines.some((line) => /^set \+x\b/.test(line));
    lines.forEach((line, index) => {
      if (!STDIN_KEY_LINE.test(line)) return;
      const window = lines.slice(Math.max(0, index - 12), index + 1).join("\n");
      if (!wholeFileOff && !TRACE_OFF.test(window)) hits.push(`${file}:${index + 1}`);
    });
  }
  return hits;
}

const read = (file: string) => fs.readFileSync(path.join(repoRoot, file), "utf8");

describe("agent-facing API key examples", () => {
  it("never show the run key in a command-line argument", () => {
    const files = SCANNED_ROOTS.flatMap(listFiles);
    expect(files.length).toBeGreaterThan(100);
    expect(findUnsafeKeyExamples(files, read)).toEqual([]);
  });

  it("expands the key into curl's stdin only where shell tracing is off", () => {
    const files = SCANNED_ROOTS.flatMap(listFiles);
    expect(findTracedKeyExpansions(files, read)).toEqual([]);
    const bare = `printf 'header = "Authorization: Bearer %s"\\n' "$PAPERCLIP_API_KEY" | curl -K - "$URL"`;
    expect(findTracedKeyExpansions(["a.md"], () => bare)).toEqual(["a.md:1"]);
    expect(findTracedKeyExpansions(["a.md"], () => `( set +x\n${bare} )`)).toEqual([]);
    expect(findTracedKeyExpansions(["a.sh"], () => `set -e\nset +x\nf() {\n${bare}\n}`)).toEqual([]);
    for (const variable of ["BOARD_API_KEY", "CF_API_TOKEN"]) {
      const other = bare.replace("PAPERCLIP_API_KEY", variable);
      expect(findTracedKeyExpansions(["a.md"], () => other)).toEqual(["a.md:1"]);
      expect(findTracedKeyExpansions(["a.md"], () => `( set +x\n${other} )`)).toEqual([]);
    }
  });

  it("detects each unsafe form it is meant to stop", () => {
    const unsafe = [
      'curl -H "Authorization: Bearer $PAPERCLIP_API_KEY" "$URL"',
      "curl -H 'Authorization: Bearer ${PAPERCLIP_API_KEY}' \"$URL\"",
      "Use Authorization: Bearer $PAPERCLIP_API_KEY on every API call.",
      "`Authorization: Bearer $PAPERCLIP_API_KEY` on Paperclip API requests",
      'curl -fsS -H "Authorization: Bearer $BOARD_API_KEY" "$PAPERCLIP_URL/api/companies"',
      "curl -H 'Authorization: Bearer ${BOARD_API_KEY}' \"$URL\"",
      'curl -sS -H "Authorization: Bearer $CF_API_TOKEN" "$CF_URL"',
    ];
    for (const line of unsafe) expect(UNSAFE_KEY_EXAMPLE.test(line)).toBe(true);
    expect(UNSAFE_KEY_EXAMPLE.test(`printf 'header = "Authorization: Bearer %s"\\n' "$PAPERCLIP_API_KEY" | curl -K -`)).toBe(false);
    expect(findUnsafeKeyExamples(["a.md"], () => unsafe[0]!)).toEqual(["a.md:1"]);
    expect(findUnsafeKeyExamples(["skills/paperclip/scripts/submit-agent-commentary.mjs"], () => unsafe[0]!)).toEqual([]);
  });

  it("keeps the helper form that the examples point to", () => {
    const skill = read("skills/paperclip/SKILL.md");
    expect(skill).toContain("paperclip_api() {");
    expect(skill).toContain(`printf 'header = "Authorization: Bearer %s"\\n' "$PAPERCLIP_API_KEY" | curl "$@" "$u"`);
    expect(skill).toContain("Never put `PAPERCLIP_API_KEY` in a command-line argument");
  });
});
