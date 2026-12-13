import { describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { SqlGuardError, assertReadOnlyScopedSql, boundedSql } from "./sql-guard.js";
import { likeSearchTerm, searchParams } from "./configured-sql.js";
import { maskResult, maskValue } from "./result-masker.js";
import { generateEd25519SshKey, inspectSshPrivateKey, sshPublicKeyFingerprint } from "./ssh-keys.js";
import { normalizeAccountId, sqlFingerprint, tenantDatabaseName, tenantLookupValue, CustomerDbQueryError } from "./queries.js";
import { answerInfoTopic, infoTopicById, unknownTopicAnswer } from "./account-info.js";
import { normalizeDatabaseSettings, serverChainProblem, testFailureMessage, toDatabaseConnectionView } from "./connections.js";
import { assertServerRoute, toServerView } from "./servers.js";
import { assertConfiguredSql, placeholderCount } from "./configured-sql.js";
import { normalizePlatformProfile, resolvePlatformProfile, DEFAULT_PLATFORM_PROFILE } from "./platform-api.js";
import { NO_TENANT_DATABASE_PATTERN } from "./sidecar-push.js";
import { CustomerDbSidecarClient, CustomerDbSidecarError } from "./sidecar-client.js";
import { CUSTOMER_DB_SIGNATURE_HEADER, CUSTOMER_DB_TIMESTAMP_HEADER, verifyCustomerDbSignature } from "./signature.js";
import { customerDbSidecarFileEnv, parseCustomerDbSidecarConfig } from "./sidecar-config.js";
import { defaultAccountCountryCode, FALLBACK_ACCOUNT_COUNTRY_CODE, phonesMatch } from "./phone-numbers.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const TENANT = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
const TENANT_PATTERN = "^(?:osarh_[a-f0-9]{20,32}|[a-f0-9]{32})$";
const tenantPattern = new RegExp(TENANT_PATTERN);
const isOther = (name: string) => name === "osarh_platform" || tenantPattern.test(name);
const check = (sql: string, database = TENANT) => assertReadOnlyScopedSql(sql, { database, isOtherDatabase: isOther });
const SERVER = "55555555-5555-4555-8555-555555555555";
const STAFF = "66666666-6666-4666-8666-666666666666";

describe("read-only SQL guard", () => {
  it("keeps queries inside their database and away from server schemas", () => {
    expect(check("SELECT o.id, `o`.amount FROM orders o JOIN users u ON u.id = o.user_id")).toContain("FROM orders o");
    expect(check(`SELECT id FROM ${TENANT}.orders;`)).toBe(`SELECT id FROM ${TENANT}.orders`);
    for (const sql of [
      "SELECT * FROM osarh_platform.users",
      `SELECT * FROM \`${OTHER}\`.\`orders\``,
      `SELECT * FROM ${OTHER}.orders`,
      "SELECT table_name FROM information_schema.tables",
      "SELECT 1 INTO @x",
      "SELECT * FROM performance_schema.threads",
      "SELECT * FROM mysql.user",
    ]) {
      expect(() => check(sql), sql).toThrow(SqlGuardError);
    }
  });

  it("rejects mutation, multi-statement, file and delay primitives", () => {
    for (const sql of [
      "UPDATE rides SET fare = 0",
      "SELECT id FROM rides; DELETE FROM rides",
      "SELECT LOAD_FILE('/etc/passwd')",
      "SELECT secret FROM users INTO OUTFILE '/tmp/leak'",
      "SELECT SLEEP(30)",
      "SELECT * FROM rides FOR UPDATE",
      "SELECT * FROM rides LOCK IN SHARE MODE",
      "SELECT 1 -- comment",
      "SELECT 1 /* comment */",
      "WITH x AS (SELECT 1) DELETE FROM rides",
      "SHOW DATABASES",
      "USE osarh_platform",
    ]) {
      expect(() => check(sql), sql).toThrow(SqlGuardError);
    }
  });

  it("accepts WITH ... SELECT and ORDER BY DESC", () => {
    expect(check("WITH recent AS (SELECT id FROM orders) SELECT id FROM recent ORDER BY id DESC")).toBeTruthy();
  });

  it("rejects variables and account, server or connection introspection", () => {
    for (const sql of [
      "SELECT @@version", "SELECT @@global.hostname", "SELECT @x", "SELECT id FROM users WHERE email LIKE '%@example.com'",
      "SELECT user()", "SELECT USER ()", "SELECT version()", "SELECT database()", "SELECT schema()", "SELECT current_user()",
      "SELECT current_user", "SELECT session_user()", "SELECT system_user()", "SELECT connection_id()",
    ]) {
      expect(() => check(sql), sql).toThrow(expect.objectContaining({ code: "sql_introspection" }));
    }
    expect(check("SELECT u.user_id, u.version, w.database_name FROM users u JOIN websites w ON w.id = u.website_id")).toBeTruthy();
  });

  it("caps rows at the configured limit plus one", () => {
    expect(boundedSql("SELECT 1", 50)).toBe("SELECT * FROM (SELECT 1) AS bounded_rows LIMIT 51");
    expect(boundedSql("SELECT 1", 500)).toBe("SELECT * FROM (SELECT 1) AS bounded_rows LIMIT 51");
  });

  it("fingerprints SQL without its literal values", () => {
    expect(sqlFingerprint("SELECT * FROM users WHERE email = 'a@b.co' AND id = 7"))
      .toBe(sqlFingerprint("select *   from users where email = 'x@y.io' and id = 99"));
    expect(sqlFingerprint("SELECT 1")).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("result masking", () => {
  it("masks personal data but keeps identifiers, amounts and timestamps readable", () => {
    const masked = maskResult({
      columns: ["id", "name", "academy_name", "email", "amount", "transaction_id", "created_at", "note"],
      rows: [[7, "Ali Hassan", "Testing Academy", "ali@example.com", "120.50", "8f3a9c2e7b1d4e6f8a0b2c4d6e8f0a1b3c5d7e9f", "2026-09-25 12:30:00", "mail ali@example.com or call 0501234567"]],
    }, ["academy_name"]);
    expect(masked.maskedColumns).toEqual(["name", "email"]);
    expect(masked.rows[0]).toEqual([7, "[masked]", "Testing Academy", "[masked]", "120.50", "8f3a9c2e7b1d4e6f8a0b2c4d6e8f0a1b3c5d7e9f", "2026-09-25 12:30:00", "mail [email] or call [phone]"]);
  });

  it("masks bare international numbers with a known country code, but not ids, timestamps or dates", () => {
    expect(maskValue("call 966501234567 or 971501234567")).toBe("call [phone] or [phone]");
    expect(maskValue("owner 201001234567")).toBe("owner [phone]");
    expect(maskValue("uae 9715012345678")).toBe("uae [phone]");
    // Epoch milliseconds, a compact date and plain ids stay readable.
    expect(maskValue("at 1795519926144 on 20261129103000 id 4815162342")).toBe("at 1795519926144 on 20261129103000 id 4815162342");
    expect(maskValue("order 966")).toBe("order 966");
  });

  it("keeps Arabic text intact and masks localized person names", () => {
    const masked = maskResult({ columns: ["id", "title", "en_name", "name_ar", "course_name"], rows: [[97, "برمجة التايمنق", "Jane Doe", "جين", "Timing"]] });
    expect(masked.rows[0]).toEqual([97, "برمجة التايمنق", "[masked]", "[masked]", "Timing"]);
  });

  it("masks tokens and credential columns", () => {
    expect(maskValue("Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijkl")).toBe("Bearer [token]");
    const masked = maskResult({ columns: ["app_id", "api_key", "password", "status"], rows: [["OSARH", "k-123", "p", 1]] });
    expect(masked.rows[0]).toEqual(["[masked]", "[masked]", "[masked]", 1]);
  });
});

describe("tenant resolution", () => {
  it("maps the tenant lookup's value to a tenant database only when it matches the pattern", () => {
    expect(tenantDatabaseName(TENANT, TENANT_PATTERN)).toBe(TENANT);
    expect(tenantDatabaseName("osarh_0123456789abcdef0123", TENANT_PATTERN)).toBe("osarh_0123456789abcdef0123");
    expect(tenantDatabaseName("osarh_platform", TENANT_PATTERN)).toBeNull();
    expect(tenantDatabaseName("mysql", TENANT_PATTERN)).toBeNull();
    expect(tenantDatabaseName(null, TENANT_PATTERN)).toBeNull();
    // No pattern: nothing is a tenant database.
    expect(tenantDatabaseName(TENANT, "")).toBeNull();
  });

  it("reads the tenant column, else the first column, of the lookup's first row", () => {
    expect(tenantLookupValue({ columns: ["id", "tenant"], rows: [[7, TENANT]] })).toBe(TENANT);
    expect(tenantLookupValue({ columns: ["uuid"], rows: [[TENANT]] })).toBe(TENANT);
    expect(tenantLookupValue({ columns: ["tenant"], rows: [] })).toBeNull();
  });

  it("accepts only positive numeric account ids", () => {
    expect(normalizeAccountId("48")).toBe("48");
    expect(normalizeAccountId(48)).toBe("48");
    for (const bad of ["0", "-1", "48; drop", "abc", "", null, "12345678901"]) expect(() => normalizeAccountId(bad)).toThrow(CustomerDbQueryError);
  });
});

describe("configured SQL", () => {
  it("passes the read-only guard and counts ? outside quotes", () => {
    expect(placeholderCount("SELECT id FROM t WHERE a = ? AND b = '?' AND `c?` = 1")).toBe(1);
    expect(assertConfiguredSql("SELECT id FROM accounts WHERE id = ?;", { label: "Lookup", placeholders: "one" })).toBe("SELECT id FROM accounts WHERE id = ?");
    expect(() => assertConfiguredSql("SELECT id FROM accounts", { label: "Lookup", placeholders: "one" })).toThrow(/exactly one \?/);
    expect(() => assertConfiguredSql("SELECT id FROM a WHERE x = ? AND y = ?", { label: "Topic", placeholders: "at_most_one" })).toThrow(/at most one/);
    expect(() => assertConfiguredSql("DELETE FROM accounts WHERE id = ?", { label: "Lookup", placeholders: "one" })).toThrow(/Lookup/);
    expect(() => assertConfiguredSql("", { label: "Lookup", placeholders: "one" })).toThrow(/required/);
  });
});

describe("info topics", () => {
  const topic = {
    id: "plan",
    description: "The account's plan",
    queries: [
      { name: "plan", scope: "central" as const, sql: "SELECT title, ends_at FROM plans WHERE account_id = ?" },
      { name: "flags", scope: "tenant" as const, sql: "SELECT flag FROM settings LIMIT 5" },
    ],
  };
  const profile = resolvePlatformProfile({ infoTopics: [topic] });

  it("dispatches a configured topic: each query runs with the account id only when it has a ?", async () => {
    const run = vi.fn(async (input: { sql: string; params?: unknown[] }) => input.sql.includes("plans")
      ? { columns: ["title", "ends_at"], rows: [["Pro", "2026-12-31"]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 1 }
      : { columns: ["flag"], rows: [["a"], ["b"]], rowCount: 2, truncated: false, maskedColumns: [], durationMs: 1 });
    const actor = { agentId: "a", runId: "r" };
    const answer = await answerInfoTopic({ run } as never, { companyId: "c", databaseId: "d", actor, accountId: "48", topic: infoTopicById(profile, "plan")!, tool: "account_info" });
    expect(answer).toEqual({
      question: "plan", accountId: "48",
      results: { plan: { rows: [{ title: "Pro", ends_at: "2026-12-31" }], rowCount: 1, truncated: false }, flags: { rows: [{ flag: "a" }, { flag: "b" }], rowCount: 2, truncated: false } },
    });
    expect(run.mock.calls[0]![0]).toMatchObject({ scope: "central", params: [48], accountId: "48", question: "plan" });
    expect(run.mock.calls[1]![0]).toMatchObject({ scope: "tenant", params: [] });
  });

  it("answers an error for a failing query, never a guess, and knows no unknown topic", async () => {
    const run = vi.fn(async () => { throw new CustomerDbQueryError("tenant_not_configured", "Tenant databases are not set up."); });
    const answer = await answerInfoTopic({ run } as never, { companyId: "c", databaseId: "d", actor: { agentId: "a", runId: "r" }, accountId: "48", topic, tool: "account_info" });
    expect(answer.results.flags).toEqual({ error: "Tenant databases are not set up." });
    expect(infoTopicById(profile, "features")).toBeNull();
    expect(infoTopicById(profile, 7)).toBeNull();
  });
});

describe("SSH keys", () => {
  it("generates an OpenSSH ed25519 key whose public half and fingerprint can be re-derived", () => {
    const key = generateEd25519SshKey();
    expect(key.privateKey).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n[\s\S]+\n-----END OPENSSH PRIVATE KEY-----\n$/);
    expect(key.publicKey).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/=]+ paperclip-database-tunnel$/);
    expect(inspectSshPrivateKey(key.privateKey)).toEqual({ publicKey: key.publicKey, fingerprint: key.fingerprint });
    expect(sshPublicKeyFingerprint(Buffer.from(key.publicKey.split(" ")[1]!, "base64"))).toBe(key.fingerprint);
  });

  it("refuses encrypted or malformed keys", () => {
    expect(() => inspectSshPrivateKey("not a key")).toThrow();
    expect(() => inspectSshPrivateKey("-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----")).toThrow(/passphrase/);
  });
});

describe("database settings", () => {
  it("validates settings and keeps limits within the caps", () => {
    // No platform defaults: the central database is required, the tenant settings optional.
    expect(() => normalizeDatabaseSettings({ host: "10.0.0.5", user: "readonly" }, null)).toThrow(/Central database name is required/);
    const config = normalizeDatabaseSettings({ host: "10.0.0.5", user: "readonly", centralDatabase: "platform" }, null);
    expect(config).toMatchObject({ connection: { host: "10.0.0.5", port: 3306, user: "readonly" }, centralDatabase: "platform", tenantDatabasePattern: "", tenantLookupSql: "", statementTimeoutMs: 5000, maxRows: 50 });
    expect(normalizeDatabaseSettings({ tenantLookupSql: "SELECT uuid AS tenant FROM websites WHERE id = ?" }, config).tenantLookupSql).toBe("SELECT uuid AS tenant FROM websites WHERE id = ?");
    expect(() => normalizeDatabaseSettings({ tenantLookupSql: "SELECT uuid FROM websites" }, config)).toThrow(/exactly one/);
    expect(() => normalizeDatabaseSettings({ tenantLookupSql: "UPDATE websites SET uuid = ? WHERE 1" }, config)).toThrow();
    expect(() => normalizeDatabaseSettings({ statementTimeoutMs: 60_000 }, config)).toThrow();
    expect(() => normalizeDatabaseSettings({ maxRows: 500 }, config)).toThrow();
    expect(() => normalizeDatabaseSettings({ tenantDatabasePattern: "osarh_.*" }, config)).toThrow();
    expect(() => normalizeDatabaseSettings({ host: "bad host" }, config)).toThrow();
    expect(normalizeDatabaseSettings({ staffAgentIds: [STAFF, STAFF] }, config).staffAgentIds).toEqual([STAFF]);
  });

  it("never puts a secret in the database view", () => {
    const view = toDatabaseConnectionView({
      id: "11111111-1111-4111-8111-111111111111", companyId: "22222222-2222-4222-8222-222222222222", provider: "osarh_mysql", engine: "mysql", name: "OSARH",
      config: normalizeDatabaseSettings({ host: "db", user: "ro", centralDatabase: "platform" }, null), serverId: SERVER, passwordSecretId: "44444444-4444-4444-8444-444444444444",
      enabled: true, status: "draft", revision: 2, lastTestAt: null, lastTestStatus: null, lastTestMessage: null,
      createdByUserId: "u", createdAt: new Date(), updatedAt: new Date(),
    }, { passwordSaved: true, academyDataSource: true });
    expect(JSON.stringify(view)).not.toContain("44444444-4444");
    expect(view.password).toEqual({ saved: true });
    expect(view).toMatchObject({ serverId: SERVER, host: "db", port: 3306, user: "ro", academyDataSource: true });
  });

  it("never puts a secret in the server view and shows only the public key", () => {
    const view = toServerView({
      id: SERVER, companyId: "22222222-2222-4222-8222-222222222222", name: "Bastion", host: "jump.example.com", port: 22, username: "tunnel",
      privateKeySecretId: "33333333-3333-4333-8333-333333333333", publicKey: "ssh-ed25519 AAAA paperclip-database-tunnel",
      hostKeyFingerprint: null, hostKeyPinnedAt: null, hostKeyPinnedByUserId: null, observedHostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
      viaServerId: null, notes: null, enabled: true, status: "draft", revision: 1, lastTestAt: null, lastTestStatus: null, lastTestMessage: null,
      createdByUserId: "u", createdAt: new Date(), updatedAt: new Date(),
    }, { keySaved: true, usedBy: { databases: 2, servers: 0 } });
    expect(JSON.stringify(view)).not.toContain("33333333-3333");
    expect(view.privateKey).toMatchObject({ saved: true, publicKey: "ssh-ed25519 AAAA paperclip-database-tunnel" });
    expect(view.hostKey.needsConfirmation).toBe(true);
    expect(view.usedBy).toEqual({ databases: 2, servers: 0 });
  });

  it("sends the database service a pattern that matches nothing when none is set", () => {
    expect(new RegExp(NO_TENANT_DATABASE_PATTERN).test(TENANT)).toBe(false);
    expect(new RegExp(NO_TENANT_DATABASE_PATTERN).test("")).toBe(false);
  });

  it("explains failed tests with fixed wording, never driver text", () => {
    expect(testFailureMessage(new CustomerDbSidecarError("host_key_mismatch", "raw detail 10.0.0.5", 409, SERVER))).toEqual({
      code: "host_key_mismatch", message: "A server's key changed since it was pinned. Check the server, then re-pin its key.", serverId: SERVER,
    });
    expect(testFailureMessage(new Error("password=hunter2")).message).toBe("The connection test failed.");
  });
});

describe("server routes (jumps)", () => {
  const servers = [
    { id: "a", name: "A", viaServerId: null },
    { id: "b", name: "B", viaServerId: "a" },
    { id: "c", name: "C", viaServerId: null },
  ];

  it("allows one jump through a directly reached server", () => {
    expect(() => assertServerRoute("c", "a", servers)).not.toThrow();
    expect(() => assertServerRoute(null, "a", servers)).not.toThrow();
    expect(() => assertServerRoute("c", null, servers)).not.toThrow();
  });

  it("refuses itself, loops, chains of two jumps and unknown servers", () => {
    expect(() => assertServerRoute("a", "a", servers)).toThrow(/itself/);
    expect(() => assertServerRoute("a", "b", servers)).toThrow(/loop/);
    expect(() => assertServerRoute("c", "b", servers)).toThrow(/only one jump/);
    expect(() => assertServerRoute("a", "c", servers)).toThrow(/must be reached directly/);
    expect(() => assertServerRoute("c", "zzz", servers)).toThrow(/not one of this company's servers/);
  });

  it("reports why a server chain cannot carry queries", () => {
    const chain = [
      { id: "j", name: "Jump", enabled: true, hostKeyFingerprint: "SHA256:x", viaServerId: null },
      { id: "s", name: "Inner", enabled: true, hostKeyFingerprint: "SHA256:y", viaServerId: "j" },
      { id: "u", name: "Unpinned", enabled: true, hostKeyFingerprint: null, viaServerId: null },
      { id: "t", name: "Behind", enabled: true, hostKeyFingerprint: "SHA256:z", viaServerId: "u" },
      { id: "d", name: "Off", enabled: false, hostKeyFingerprint: "SHA256:w", viaServerId: null },
    ];
    expect(serverChainProblem(null, chain)).toBeNull();
    expect(serverChainProblem("s", chain)).toBeNull();
    expect(serverChainProblem("u", chain)).toMatch(/Unpinned's key is not pinned/);
    expect(serverChainProblem("t", chain)).toMatch(/Unpinned's key is not pinned/);
    expect(serverChainProblem("d", chain)).toMatch(/Off is disabled/);
    expect(serverChainProblem("missing", chain)).toMatch(/no longer exists/);
  });
});

describe("account answers without a data source", () => {
  it("answers unknown, never a guess", () => {
    expect(unknownTopicAnswer("status", "48")).toMatchObject({ question: "status", accountId: "48", unknown: true });
  });
});

describe("migration 0469 backfill", () => {
  const sql = readFileSync(new URL("../../../../packages/db/src/migrations/0469_generic_customer_platform.sql", import.meta.url), "utf8");
  const literal = /SET "profile" = '((?:[^']|'')*)'::jsonb/.exec(sql)?.[1];
  const stored = JSON.parse(literal!.replaceAll("''", "'"));

  it("writes a profile that passes the same checks as a save, with the values the code used to hard-code", () => {
    const profile = normalizePlatformProfile(stored, DEFAULT_PLATFORM_PROFILE);
    expect(profile.settingsPath).toBe("/api/internal/academies/{accountId}/self-service-settings");
    expect([profile.timestampHeader, profile.signatureHeader, profile.actorSource]).toEqual(["X-Osarh-Timestamp", "X-Osarh-Signature", "paperclip-whatsapp"]);
    expect(profile.actions.map((action) => action.id)).toEqual(["sms", "renewal_reminder_email", "screenshot_detection", "lesson_bottom_bar", "search_hide_sub_categories", "search_hide_most_ordered"]);
    expect(profile.actions[0]!.warnings?.off?.en).toMatch(/turning SMS off also turns off login by mobile number/);
    expect(profile.infoTopics.map((topic) => topic.id)).toEqual(["features", "subscription", "status"]);
    expect(profile.ownerLookupSql).toMatch(/AS phone.*AS active.*AS verified/);
  });

  it("backfills the database settings only where a key is missing", () => {
    for (const key of ["centralDatabase", "tenantDatabasePattern", "tenantLookupSql"]) expect(sql).toContain(`WHERE "config"->>'${key}' IS NULL`);
    expect(sql).toContain("SELECT uuid AS tenant FROM websites WHERE id = ? AND deleted_at IS NULL");
    expect(() => assertConfiguredSql("SELECT uuid AS tenant FROM websites WHERE id = ? AND deleted_at IS NULL", { label: "Tenant lookup", placeholders: "one" })).not.toThrow();
  });
});

describe("database sidecar config names", () => {
  const secret = "k".repeat(40);
  it("reads the generic names, and still accepts the older ones", () => {
    expect(parseCustomerDbSidecarConfig({ PAPERCLIP_CUSTOMER_DB_SIDECAR_URL: "http://db-sidecar:8788/", PAPERCLIP_CUSTOMER_DB_SIDECAR_SECRET: secret })?.url).toBe("http://db-sidecar:8788");
    expect(parseCustomerDbSidecarConfig({ PAPERCLIP_OSARH_DB_SIDECAR_URL: "http://old:8788", PAPERCLIP_OSARH_DB_SIDECAR_SECRET: secret })?.url).toBe("http://old:8788");
  });
  it("never mixes a generic URL with an older secret", () => {
    expect(parseCustomerDbSidecarConfig({ PAPERCLIP_CUSTOMER_DB_SIDECAR_URL: "http://db-sidecar:8788", PAPERCLIP_OSARH_DB_SIDECAR_SECRET: secret })).toBeNull();
  });  it("reads the generic instance file first and the older file name only when it is absent", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sidecar-file-"));
    const generic = path.join(dir, "customer-db-sidecar.json");
    const legacy = path.join(dir, "osarh-db-sidecar.json");
    writeFileSync(legacy, JSON.stringify({ url: "http://old:8788", secret }));
    expect(customerDbSidecarFileEnv([generic, legacy]).PAPERCLIP_CUSTOMER_DB_SIDECAR_URL).toBe("http://old:8788");
    writeFileSync(generic, JSON.stringify({ url: "http://new:8788", secret }));
    expect(customerDbSidecarFileEnv([generic, legacy]).PAPERCLIP_CUSTOMER_DB_SIDECAR_URL).toBe("http://new:8788");
    expect(customerDbSidecarFileEnv([path.join(dir, "missing.json")])).toEqual({});
  });
});

describe("default account country code", () => {
  it("keeps the historical fallback when the instance sets none", () => {
    expect(defaultAccountCountryCode({})).toBe(FALLBACK_ACCOUNT_COUNTRY_CODE);
    expect(defaultAccountCountryCode({ PAPERCLIP_CUSTOMER_DEFAULT_COUNTRY_CODE: "not a code" })).toBe(FALLBACK_ACCOUNT_COUNTRY_CODE);
  });
  it("uses the instance setting, with or without a leading + or 00", () => {
    expect(defaultAccountCountryCode({ PAPERCLIP_CUSTOMER_DEFAULT_COUNTRY_CODE: "+44" })).toBe("44");
    expect(defaultAccountCountryCode({ PAPERCLIP_CUSTOMER_DEFAULT_COUNTRY_CODE: "001" })).toBe("1");
  });
  it("matches national-form numbers against the country passed in", () => {
    expect(phonesMatch("447700900123", "07700900123", "44")).toBe(true);
    expect(phonesMatch("447700900123", "07700900123", "966")).toBe(false);
  });
});

describe("database sidecar client", () => {
  const secret = "s".repeat(40);
  const config = () => parseCustomerDbSidecarConfig({ PAPERCLIP_OSARH_DB_SIDECAR_URL: "http://osarh-db-sidecar:8788", PAPERCLIP_OSARH_DB_SIDECAR_SECRET: secret })!;

  it("signs the config push with the shared v1 scheme the sidecar verifies", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new CustomerDbSidecarClient(config, (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ configured: true, applied: false, stale: true, version: 9 }), { status: 200 });
    }) as unknown as typeof fetch);
    const pushed = await client.pushConfig({
      version: 3,
      servers: [{ id: SERVER, host: "jump", port: 22, username: "t", privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----\n", hostKeyFingerprint: null, viaServerId: null }],
      databases: [{ id: "11111111-1111-4111-8111-111111111111", engine: "mysql", serverId: SERVER, host: "db", port: 3306, user: "ro", password: "pw",
        centralDatabase: "osarh_platform", tenantDatabasePattern: TENANT_PATTERN, limits: { statementTimeoutMs: 5000, maxRows: 50 } }],
    });
    expect(pushed).toEqual({ applied: false, version: 9 });
    const headers = calls[0]!.init.headers as Record<string, string>;
    const body = String(calls[0]!.init.body);
    expect(calls[0]!.url).toBe("http://osarh-db-sidecar:8788/config");
    expect(verifyCustomerDbSignature({ secret, method: "POST", path: "/config", timestamp: headers[CUSTOMER_DB_TIMESTAMP_HEADER], signature: headers[CUSTOMER_DB_SIGNATURE_HEADER], body })).toEqual({ ok: true });
    const expected = createHmac("sha256", secret).update(`v1\nPOST\n/config\n${headers[CUSTOMER_DB_TIMESTAMP_HEADER]}\n`).update(body).digest("hex");
    expect(headers[CUSTOMER_DB_SIGNATURE_HEADER]).toBe(`v1=${expected}`);
    expect(JSON.stringify(config())).not.toContain(secret);
  });

  it("passes the sidecar's refusal codes through and never echoes fetch internals", async () => {
    const refused = new CustomerDbSidecarClient(config, (async () => new Response(JSON.stringify({ error: "unconfigured", message: "not configured" }), { status: 409 })) as unknown as typeof fetch);
    await expect(refused.query({ databaseId: SERVER, database: "osarh_platform", sql: "SELECT 1", timeoutMs: 5000, maxRows: 50 })).rejects.toMatchObject({ code: "unconfigured", status: 409 });
    const hop = new CustomerDbSidecarClient(config, (async () => new Response(JSON.stringify({ error: "host_key_mismatch", message: "m", serverId: SERVER }), { status: 409 })) as unknown as typeof fetch);
    await expect(hop.testServer(SERVER)).rejects.toMatchObject({ code: "host_key_mismatch", serverId: SERVER });
    const down = new CustomerDbSidecarClient(config, (async () => { throw new Error("connect ECONNREFUSED http://osarh-db-sidecar:8788"); }) as unknown as typeof fetch);
    await expect(down.health()).rejects.toMatchObject({ code: "unavailable", message: "The database service did not answer" });
  });
});

describe("account search text", () => {
  it("escapes LIKE wildcards, trims, and refuses too short or too long text", () => {
    expect(likeSearchTerm("  منسوج ")).toBe("%منسوج%");
    expect(likeSearchTerm("50%_off")).toBe("%50\\%\\_off%");
    expect(likeSearchTerm("a")).toBeNull();
    expect(likeSearchTerm("x".repeat(81))).toBeNull();
    expect(likeSearchTerm(5)).toBeNull();
  });
  it("binds the same text to every placeholder", () => {
    expect(searchParams("SELECT id FROM t WHERE a LIKE ? OR b LIKE ?", "%x%")).toEqual(["%x%", "%x%"]);
  });
});

describe("mail lookup settings", () => {
  const messagesSql = "SELECT status FROM outbound_mail WHERE recipient_hash = ? AND (? IS NULL OR website_id = ?) ORDER BY id DESC LIMIT 20";
  const blocksSql = "SELECT 'provider_block' AS kind, suppressed AS active FROM mail_suppressions WHERE recipient_hash = ? UNION ALL SELECT 'temporary_pause' AS kind, cooldown_until > UTC_TIMESTAMP(6) AS active FROM mail_recipient_cooldowns WHERE recipient_hash = ?";
  const base = { settingsPath: "/api/accounts/{accountId}/settings" };

  it("saves, keeps and clears the lookup; checks it like any saved SQL", () => {
    const saved = normalizePlatformProfile({ ...base, mailLookup: { messagesSql: `${messagesSql};`, blocksSql } }, DEFAULT_PLATFORM_PROFILE);
    expect(saved.mailLookup).toEqual({ messagesSql, blocksSql });
    expect(normalizePlatformProfile(base, saved).mailLookup).toEqual(saved.mailLookup);
    expect(normalizePlatformProfile({ ...base, mailLookup: null }, saved).mailLookup).toBeNull();
    expect(normalizePlatformProfile({ ...base, mailLookup: { messagesSql, blocksSql: "" } }, saved).mailLookup).toEqual({ messagesSql, blocksSql: null });
    expect(() => normalizePlatformProfile({ ...base, mailLookup: { messagesSql: "DELETE FROM outbound_mail WHERE recipient_hash = ?" } }, saved)).toThrow();
    expect(() => normalizePlatformProfile({ ...base, mailLookup: { messagesSql: "SELECT status FROM outbound_mail" } }, saved)).toThrow(/one to four/);
    expect(resolvePlatformProfile({ mailLookup: { messagesSql, blocksSql: null } } as never).mailLookup).toEqual({ messagesSql, blocksSql: null });
    expect(resolvePlatformProfile(null).mailLookup).toBeNull();
  });
});
