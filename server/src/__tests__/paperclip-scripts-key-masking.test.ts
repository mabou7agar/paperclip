import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

// The two skill scripts print the API's error message on failure. The run key must never appear in that
// output, including when the key sits across the 300-character limit on the message, and `bash -x`
// must not print it either. Synthetic key only.

const SKILLS = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../skills/paperclip/scripts");
const TOKEN = "otherBearer0123456789.TokenValue_~+/=-abcdefghij";
const KEY = `synthetic-${"AbC123._~+/=-".repeat(10)}`.slice(0, 138);

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

async function startFailingApi(prefixLength: number, prefix = "", echoedKey = KEY): Promise<string> {
  const server = http.createServer((_req, res) => {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `${"x".repeat(prefixLength - prefix.length)}${prefix}${echoedKey} tail` }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function run(script: string, args: string[], apiUrl: string, bashFlags: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "key-mask-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "a.txt");
  fs.writeFileSync(file, "hi");
  return new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    const child = spawn("bash", [...bashFlags, path.join(SKILLS, script), ...args.map((a) => a.replace("FILE", file))], {
      env: {
        ...process.env,
        PAPERCLIP_API_URL: apiUrl,
        PAPERCLIP_API_KEY: KEY,
        PAPERCLIP_RUN_ID: "run-1",
        PAPERCLIP_COMPANY_ID: "company-1",
        PAPERCLIP_TASK_ID: "issue-1",
        PAPERCLIP_HELPER_STATE_DIR: path.join(dir, "state"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end();
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}

const SCRIPTS: Array<[string, string[]]> = [
  ["paperclip-issue-update.sh", ["--issue-id", "issue-1", "--status", "done", "--comment", "hi"]],
  ["paperclip-upload-artifact.sh", ["FILE", "--title", "t"]],
];

describe.each(SCRIPTS)("%s key masking", (script, args) => {
  it.each([0, 170, 200, 250, 290, 299])("masks the key when the message holds it from character %i", async (start) => {
    const api = await startFailingApi(start);
    const result = await run(script, args, api);
    expect(result.code).toBe(1);
    expect(result.out).toContain("HTTP 403");
    // No 8-character piece of the key may appear, so a cut-off key is caught too.
    for (let i = 0; i + 8 <= KEY.length; i += 1) expect(result.out).not.toContain(KEY.slice(i, i + 8));
  });

  it.each(["Bearer ", "Bearer\t", "Bearer\n", "bearer\r\n", "Bearer\u0000", "Bearer\u007f"])(
    "masks a bearer value that is not the run key, after %j",
    async (scheme) => {
      const api = await startFailingApi(250, scheme, TOKEN);
      const result = await run(script, args, api);
      expect(result.code).toBe(1);
      expect(result.out).toContain("HTTP 403");
      for (let i = 0; i + 8 <= TOKEN.length; i += 1) expect(result.out).not.toContain(TOKEN.slice(i, i + 8));
    },
  );

  it.each(["\u0001", "\u0008", "\u0009", "\n", "\u000b", "\u001f", "\u007f", "\u0000"])("masks a key echoed with control character %j inside it", async (control) => {
    const api = await startFailingApi(10, "", `${KEY.slice(0, 60)}${control}${KEY.slice(60)}`);
    const result = await run(script, args, api);
    expect(result.code).toBe(1);
    for (let i = 0; i + 8 <= KEY.length; i += 1) expect(result.out).not.toContain(KEY.slice(i, i + 8));
  });

  it("does not print the key under bash -x", async () => {
    const api = await startFailingApi(10);
    const result = await run(script, args, api, ["-x"]);
    for (let i = 0; i + 8 <= KEY.length; i += 1) expect(result.out).not.toContain(KEY.slice(i, i + 8));
  });
});
