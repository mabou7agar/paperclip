import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { SqlGuardError, assertReadOnlyScopedSql, boundedSql } from "./sql-guard.js";
import { maskResult, maskValue } from "./result-masker.js";
import { generateEd25519SshKey, inspectSshPrivateKey, sshPublicKeyFingerprint } from "./ssh-keys.js";
import { normalizeAcademyId, sqlFingerprint, tenantDatabaseName, OsarhQueryError } from "./queries.js";
import { featuresAnswer, statusAnswer, subscriptionAnswer, ACADEMY_INFO_SQL } from "./academy-info.js";
import { DEFAULT_TENANT_DATABASE_PATTERN, normalizeConnectionConfig, testFailureMessage, toDatabaseConnectionView } from "./connections.js";
import { OsarhDbSidecarClient, OsarhDbSidecarError } from "./sidecar-client.js";
import { OSARH_DB_SIGNATURE_HEADER, OSARH_DB_TIMESTAMP_HEADER, verifyOsarhDbSignature } from "./signature.js";
import { parseOsarhDbSidecarConfig } from "./sidecar-config.js";

const TENANT = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
const tenantPattern = new RegExp(DEFAULT_TENANT_DATABASE_PATTERN);
const isOther = (name: string) => name === "osarh_platform" || tenantPattern.test(name);
const check = (sql: string, database = TENANT) => assertReadOnlyScopedSql(sql, { database, isOtherDatabase: isOther });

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

  it("accepts WITH ... SELECT, ORDER BY DESC and the fixed academy questions", () => {
    expect(check("WITH recent AS (SELECT id FROM orders) SELECT id FROM recent ORDER BY id DESC")).toBeTruthy();
    for (const sql of [ACADEMY_INFO_SQL.status, ACADEMY_INFO_SQL.subscription, ACADEMY_INFO_SQL.packageFeatures]) {
      expect(() => assertReadOnlyScopedSql(sql, { database: "osarh_platform", isOtherDatabase: isOther })).not.toThrow();
    }
    expect(() => check(ACADEMY_INFO_SQL.smsSettings)).not.toThrow();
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
  it("maps websites.uuid to a tenant database only when it matches the pattern", () => {
    expect(tenantDatabaseName(TENANT, DEFAULT_TENANT_DATABASE_PATTERN)).toBe(TENANT);
    expect(tenantDatabaseName("osarh_0123456789abcdef0123", DEFAULT_TENANT_DATABASE_PATTERN)).toBe("osarh_0123456789abcdef0123");
    expect(tenantDatabaseName("osarh_platform", DEFAULT_TENANT_DATABASE_PATTERN)).toBeNull();
    expect(tenantDatabaseName("mysql", DEFAULT_TENANT_DATABASE_PATTERN)).toBeNull();
    expect(tenantDatabaseName(null, DEFAULT_TENANT_DATABASE_PATTERN)).toBeNull();
  });

  it("accepts only positive numeric academy ids", () => {
    expect(normalizeAcademyId("48")).toBe("48");
    expect(normalizeAcademyId(48)).toBe("48");
    for (const bad of ["0", "-1", "48; drop", "abc", "", null, "12345678901"]) expect(() => normalizeAcademyId(bad)).toThrow(OsarhQueryError);
  });
});

describe("academy questions", () => {
  it("answers status, and unknown when nothing is found", () => {
    expect(statusAnswer({ columns: ["academy_status", "academy_deleted", "domain", "is_default", "domain_status"], rows: [[1, 0, "academy.example.com", 1, 1], [1, 0, "old.example.com", 0, 0]], rowCount: 2, truncated: false, maskedColumns: [], durationMs: 1 }))
      .toEqual({ academy: "active", domains: [{ domain: "academy.example.com", default: true, active: true }, { domain: "old.example.com", default: false, active: false }] });
    expect(statusAnswer({ columns: [], rows: [], rowCount: 0, truncated: false, maskedColumns: [], durationMs: 1 })).toEqual({ academy: "unknown", domains: [] });
  });

  it("answers the subscription from the current package row", () => {
    expect(subscriptionAnswer({
      columns: ["plan_title", "paid", "is_trial", "start_date", "end_date", "price_period", "is_current"],
      rows: [["{\"en\":\"Pro\",\"ar\":\"احترافي\"}", 1, 0, "2026-01-01", "2026-12-31 00:00:00", "yearly", 1]],
      rowCount: 1, truncated: false, maskedColumns: [], durationMs: 1,
    })).toEqual({ plan: { en: "Pro", ar: "احترافي" }, status: "active", trial: false, startDate: "2026-01-01", endDate: "2026-12-31", billingPeriod: "yearly" });
  });

  it("reports SMS from presence flags only, and unknown when it cannot tell", () => {
    const pkg = { columns: ["id", "can_use_store", "can_use_api", "price", "order_id", "users_count"], rows: [[1, 1, 0, "99.00", "ORD-1", 500]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 1 };
    const sms = { columns: ["sms_active", "sms_account_present", "sms_sender_present"], rows: [["1", 1, 1]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 1 };
    const answer = featuresAnswer(pkg, sms);
    expect(answer).toEqual({ modules: { can_use_store: true, can_use_api: false }, limits: { users_count: 500 }, sms: { enabled: true, provider: "Unifonic" } });
    expect(JSON.stringify(answer)).not.toContain("ORD-1");
    expect(featuresAnswer(null, null)).toEqual({ modules: "unknown", limits: "unknown", sms: { enabled: "unknown", provider: "unknown" } });
    expect(featuresAnswer(null, { ...sms, rows: [["1", 0, 1]] }).sms).toEqual({ enabled: false, provider: null });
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

describe("database connection settings", () => {
  it("validates settings and keeps limits within the caps", () => {
    const config = normalizeConnectionConfig({ ssh: { host: "jump.example.com", username: "tunnel" }, mysql: { host: "10.0.0.5", user: "readonly" } }, null);
    expect(config).toMatchObject({ ssh: { port: 22 }, mysql: { port: 3306 }, centralDatabase: "osarh_platform", statementTimeoutMs: 5000, maxRows: 50 });
    expect(() => normalizeConnectionConfig({ ...config, statementTimeoutMs: 60_000 }, null)).toThrow();
    expect(() => normalizeConnectionConfig({ ...config, maxRows: 500 }, null)).toThrow();
    expect(() => normalizeConnectionConfig({ ...config, tenantDatabasePattern: "osarh_.*" }, null)).toThrow();
    expect(() => normalizeConnectionConfig({ ssh: { host: "bad host" } }, config)).toThrow();
  });

  it("never puts a secret in the view", () => {
    const view = toDatabaseConnectionView({
      id: "11111111-1111-4111-8111-111111111111", companyId: "22222222-2222-4222-8222-222222222222", provider: "osarh_mysql", name: "OSARH",
      config: normalizeConnectionConfig({ ssh: { host: "jump.example.com", username: "tunnel" }, mysql: { host: "db", user: "ro" } }, null),
      sshPrivateKeySecretId: "33333333-3333-4333-8333-333333333333", mysqlPasswordSecretId: "44444444-4444-4444-8444-444444444444",
      sshPublicKey: "ssh-ed25519 AAAA paperclip-database-tunnel", sshHostKeyFingerprint: null, sshHostKeyPinnedAt: null, sshHostKeyPinnedByUserId: null,
      observedHostKeyFingerprint: `SHA256:${"A".repeat(43)}`, status: "draft", revision: 2, lastTestAt: null, lastTestStatus: null, lastTestMessage: null,
      createdByUserId: "u", createdAt: new Date(), updatedAt: new Date(),
    }, { sshKeySaved: true, passwordSaved: true });
    const json = JSON.stringify(view);
    expect(json).not.toContain("33333333-3333");
    expect(json).not.toContain("44444444-4444");
    expect(view.mysqlPassword).toEqual({ saved: true });
    expect(view.hostKey.needsConfirmation).toBe(true);
  });

  it("explains failed tests with fixed wording, never driver text", () => {
    expect(testFailureMessage(new OsarhDbSidecarError("host_key_mismatch", "raw detail 10.0.0.5"))).toEqual({
      code: "host_key_mismatch", message: "The jump host's key changed since it was pinned. Check the server, then re-pin the key.",
    });
    expect(testFailureMessage(new Error("password=hunter2")).message).toBe("The connection test failed.");
  });
});

describe("database sidecar client", () => {
  const secret = "s".repeat(40);
  const config = () => parseOsarhDbSidecarConfig({ PAPERCLIP_OSARH_DB_SIDECAR_URL: "http://osarh-db-sidecar:8788", PAPERCLIP_OSARH_DB_SIDECAR_SECRET: secret })!;

  it("signs the config push with the shared v1 scheme the sidecar verifies", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new OsarhDbSidecarClient(config, (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ configured: true, revision: "3", pinned: false }), { status: 200 });
    }) as unknown as typeof fetch);
    await client.pushConfig({
      connectionId: "11111111-1111-4111-8111-111111111111", revision: "3",
      ssh: { host: "jump", port: 22, username: "t", privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----\n", hostKeyFingerprint: null },
      mysql: { host: "db", port: 3306, user: "ro", password: "pw" },
      centralDatabase: "osarh_platform", tenantDatabasePattern: DEFAULT_TENANT_DATABASE_PATTERN, limits: { statementTimeoutMs: 5000, maxRows: 50 },
    });
    const headers = calls[0]!.init.headers as Record<string, string>;
    const body = String(calls[0]!.init.body);
    expect(calls[0]!.url).toBe("http://osarh-db-sidecar:8788/config");
    expect(verifyOsarhDbSignature({ secret, method: "POST", path: "/config", timestamp: headers[OSARH_DB_TIMESTAMP_HEADER], signature: headers[OSARH_DB_SIGNATURE_HEADER], body })).toEqual({ ok: true });
    const expected = createHmac("sha256", secret).update(`v1\nPOST\n/config\n${headers[OSARH_DB_TIMESTAMP_HEADER]}\n`).update(body).digest("hex");
    expect(headers[OSARH_DB_SIGNATURE_HEADER]).toBe(`v1=${expected}`);
    expect(JSON.stringify(config())).not.toContain(secret);
  });

  it("passes the sidecar's refusal codes through and never echoes fetch internals", async () => {
    const refused = new OsarhDbSidecarClient(config, (async () => new Response(JSON.stringify({ error: "unconfigured", message: "not configured" }), { status: 409 })) as unknown as typeof fetch);
    await expect(refused.query({ database: "osarh_platform", sql: "SELECT 1", timeoutMs: 5000, maxRows: 50 })).rejects.toMatchObject({ code: "unconfigured", status: 409 });
    const down = new OsarhDbSidecarClient(config, (async () => { throw new Error("connect ECONNREFUSED http://osarh-db-sidecar:8788"); }) as unknown as typeof fetch);
    await expect(down.health()).rejects.toMatchObject({ code: "unavailable", message: "The database service did not answer" });
  });
});
