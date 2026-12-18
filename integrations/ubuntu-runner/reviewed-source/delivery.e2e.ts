import { test, expect } from "e2e";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("reviewed source, rejection and deduplication", async () => {
  const result = spawnSync("python3", ["-B", "-m", "unittest", "test_delivery"], {
    cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(result.stderr || String(result.error));
  expect(result.stderr).toContain("Ran 10 tests");
});
