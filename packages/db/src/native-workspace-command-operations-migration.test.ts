import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { applyPendingMigrations } from "./client.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const migrationFile = "0470_native_workspace_command_operations.sql";

(support.supported ? describe : describe.skip)("native workspace command operations migration", () => {
  it("adds only the operation record, keeps legacy rows, holds one active operation per workspace and rolls back by drop", async () => {
    const database = await startEmbeddedPostgresTestDatabase("native-workspace-command-operations-");
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      const [company] = await sql`INSERT INTO companies (name, issue_prefix) VALUES ('Broker record', 'BR1') RETURNING id`;
      const agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
      await sql`INSERT INTO agents (id, company_id, name) VALUES (${agentId}, ${company!.id}, 'Worker')`;
      await sql`INSERT INTO issues (id, company_id, title) VALUES (${issueId}, ${company!.id}, 'Legacy task')`;
      await sql`INSERT INTO heartbeat_runs (id, company_id, agent_id, native_issue_id, result_json)
        VALUES (${runId}, ${company!.id}, ${agentId}, ${issueId}, ${sql.json({ bridgeToolReceipts: { a: { state: "pending" } } })})`;
      const before = await sql`SELECT id, result_json FROM heartbeat_runs WHERE id = ${runId}`;

      // Replay the migration on a database that already has legacy rows.
      const content = await readFile(new URL(`./migrations/${migrationFile}`, import.meta.url), "utf8");
      await sql`DROP TABLE native_workspace_command_operations`;
      await sql`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${createHash("sha256").update(content).digest("hex")}`;
      await applyPendingMigrations(database.connectionString);
      expect(await sql`SELECT id, result_json FROM heartbeat_runs WHERE id = ${runId}`).toEqual(before);
      expect(await sql`SELECT count(*)::int AS count FROM native_workspace_command_operations`).toEqual([{ count: 0 }]);

      const insert = (grantId: string, callKey: string, state: string) => sql`INSERT INTO native_workspace_command_operations
        (company_id, issue_id, run_id, agent_id, grant_id, call_key, workspace_key, workspace_generation, vector_id, vector_digest, policy_digest, state)
        VALUES (${company!.id}, ${issueId}, ${runId}, ${agentId}, ${grantId}, ${callKey}, 'workspace', 1, 'echo', ${"a".repeat(64)}, ${"b".repeat(64)}, ${state})`;
      await insert("0".repeat(32), "call-1", "quarantined");
      await expect(insert("1".repeat(32), "call-2", "intent")).rejects.toThrow(/active_workspace_idx/);
      await sql`UPDATE native_workspace_command_operations SET state = 'torn_down' WHERE grant_id = ${"0".repeat(32)}`;
      await insert("1".repeat(32), "call-2", "intent");
      await expect(insert("2".repeat(32), "call-3", "finished")).rejects.toThrow(/state_check/);
      await expect(insert("not-hex", "call-4", "not_started")).rejects.toThrow(/grant_id_check/);

      // Re-running is a no-op, and the documented rollback removes only this table.
      await sql.unsafe(content);
      await sql`DROP TABLE native_workspace_command_operations`;
      expect(await sql`SELECT id, result_json FROM heartbeat_runs WHERE id = ${runId}`).toEqual(before);
    } finally {
      await sql.end();
      await database.cleanup();
    }
  }, 120_000);
});
