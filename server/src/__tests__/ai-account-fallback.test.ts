import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, aiProviderDefaults, companies, connectionGrants, createDb, toolApplications, toolConnections } from "@paperclipai/db";
import { agentRuntimeConfigSchema } from "@paperclipai/shared";
import { aiAccountUserFor } from "../services/ai-account-fallback.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("agent AI account fallback", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const otherAgentId = randomUUID();
  const binding = { provider: "anthropic", method: "subscription", mode: "responsible_user" } as const;
  const setFallback = (id: string, userId: string | undefined) =>
    db.update(agents).set({ runtimeConfig: userId ? { aiAccountFallbackUserId: userId } : {} }).where(eq(agents.id, id));

  async function giveDefault(userId: string) {
    const [application] = await db.insert(toolApplications).values({
      companyId, applicationKey: `claude-${randomUUID()}`, name: `Claude ${userId}`, type: "mcp_http", status: "active", metadata: {},
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId, applicationId: application!.id, name: `${userId} Claude`, uid: `claude/${randomUUID()}`,
      transport: "mcp_remote", authKind: "api_key", credentialPolicy: "per_user", status: "active", enabled: true, healthStatus: "ok",
    }).returning();
    const [grant] = await db.insert(connectionGrants).values({
      companyId, connectionId: connection!.id, kind: "user", subjectUserId: userId, status: "active", isDefault: false,
    }).returning();
    await db.insert(aiProviderDefaults).values({ companyId, userId, provider: "anthropic", grantId: grant!.id });
  }

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-ai-account-fallback-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Fallback", issuePrefix: "FALL", requireBoardApprovalForNewAgents: false });
    for (const id of [agentId, otherAgentId]) {
      await db.insert(agents).values({
        id, companyId, name: `Support ${id.slice(0, 4)}`, role: "support", status: "active",
        adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });
    }
    await giveDefault("owner");
    await giveDefault("member-with-account");
  }, 90_000);

  afterAll(async () => {
    await database?.cleanup?.();
  });

  it("the setting is part of the agent runtime config", () => {
    expect(agentRuntimeConfigSchema.parse({ aiAccountFallbackUserId: "owner" })).toMatchObject({ aiAccountFallbackUserId: "owner" });
    expect(agentRuntimeConfigSchema.safeParse({ aiAccountFallbackUserId: "" }).success).toBe(false);
  });

  it("without a fallback the requester's own account is used", async () => {
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: "member-no-account", binding })).toBe("member-no-account");
  });

  it("falls back only for people without their own default, only on that agent and provider", async () => {
    await setFallback(agentId, "owner");
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: "member-no-account", binding })).toBe("owner");
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: null, binding })).toBe("owner");
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: "member-with-account", binding })).toBe("member-with-account");
    expect(await aiAccountUserFor(db, { companyId, agentId: otherAgentId, responsibleUserId: "member-no-account", binding })).toBe("member-no-account");
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: "member-no-account", binding: { ...binding, provider: "openai" } })).toBe("member-no-account");
  });

  it("ignores a fallback member who has no default, and explicit shared or personal accounts", async () => {
    await setFallback(agentId, "member-no-account-either");
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: "member-no-account", binding })).toBe("member-no-account");
    await setFallback(agentId, "owner");
    const shared = { provider: "anthropic", method: "api_key", mode: "shared", connectionId: randomUUID(), grantId: randomUUID() } as const;
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: "member-no-account", binding: shared })).toBe("member-no-account");
    await setFallback(agentId, undefined);
  });
});
