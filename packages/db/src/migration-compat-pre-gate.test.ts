import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyMigrationSql } from "./migration-compatibility.js";
import { isPreCompatibilityGateMigration, PRE_COMPATIBILITY_GATE_MIGRATIONS } from "./migration-compat-pre-gate.js";

const migrationsDir = fileURLToPath(new URL("./migrations/", import.meta.url));
const read = (fileName: string) => readFileSync(`${migrationsDir}${fileName}`, "utf8");

describe("pre-compatibility-gate upstream migrations", () => {
  it("matches every listed migration only with its released content", () => {
    for (const fileName of PRE_COMPATIBILITY_GATE_MIGRATIONS.keys()) {
      const sql = read(fileName);
      expect(isPreCompatibilityGateMigration(fileName, sql), fileName).toBe(true);
      expect(isPreCompatibilityGateMigration(`packages/db/src/migrations/${fileName}`, sql), fileName).toBe(true);
      expect(isPreCompatibilityGateMigration(fileName, `${sql}\n-- edited`), fileName).toBe(false);
    }
  });

  it("does not exempt other migrations with the same content", () => {
    const [fileName] = PRE_COMPATIBILITY_GATE_MIGRATIONS.keys();
    expect(isPreCompatibilityGateMigration("9999_other.sql", read(fileName!))).toBe(false);
  });

  it("keeps the maintenance-deploy classification of the staged ones", () => {
    expect(classifyMigrationSql(read("0483_better_auth_account_identity.sql")).compatibility).toBe("requires_staging");
    expect(classifyMigrationSql(read("0484_drop_project_environment.sql")).compatibility).toBe("requires_staging");
  });
});
