import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, aiProviderDefaults, companies, connectionGrants, createDb, toolApplications, toolConnections } from "@paperclipai/db";
import { aiAccountUserFor, hasOwnAiDefault, lendAiAccount, listAiAccountSponsors, stopLendingAiAccount } from "../services/ai-account-sponsors.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("lent AI accounts", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const otherAgentId = randomUUID();
  const binding = { provider: "anthropic", method: "subscription", mode: "responsible_user" } as const;

  async function giveDefault(userId: string) {
    const [application] = await db.insert(toolApplications).values({
      companyId, applicationKey: `claude-${randomUUID()}`, name: "Claude", type: "mcp_http", status: "active", metadata: {},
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
    database = await startEmbeddedPostgresTestDatabase("paperclip-ai-account-sponsors-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Lending", issuePrefix: "LEND", requireBoardApprovalForNewAgents: false });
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

  it("uses the requester's own account when there is no loan", async () => {
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: "member-no-account", binding })).toBe("member-no-account");
  });

  it("falls back to the lent account only for people without their own default, only on that agent", async () => {
    expect(await hasOwnAiDefault(db, companyId, "owner", "anthropic")).toBe(true);
    await lendAiAccount(db, { companyId, agentId, provider: "anthropic", sponsorUserId: "owner" });
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: "member-no-account", binding })).toBe("owner");
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: null, binding })).toBe("owner");
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: "member-with-account", binding })).toBe("member-with-account");
    expect(await aiAccountUserFor(db, { companyId, agentId: otherAgentId, responsibleUserId: "member-no-account", binding })).toBe("member-no-account");
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: "member-no-account", binding: { ...binding, provider: "openai" } })).toBe("member-no-account");
  });

  it("never changes explicitly chosen shared or personal accounts", async () => {
    const shared = { provider: "anthropic", method: "api_key", mode: "shared", connectionId: randomUUID(), grantId: randomUUID() } as const;
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: "member-no-account", binding: shared })).toBe("member-no-account");
  });

  it("one loan per agent and provider; stopping it restores the requester's account", async () => {
    await lendAiAccount(db, { companyId, agentId, provider: "anthropic", sponsorUserId: "member-with-account" });
    expect((await listAiAccountSponsors(db, companyId)).filter((row) => row.agentId === agentId)).toHaveLength(1);
    expect(await stopLendingAiAccount(db, { companyId, agentId, provider: "anthropic" })).toEqual({ sponsorUserId: "member-with-account" });
    expect(await aiAccountUserFor(db, { companyId, agentId, responsibleUserId: "member-no-account", binding })).toBe("member-no-account");
    expect(await stopLendingAiAccount(db, { companyId, agentId, provider: "anthropic" })).toBeNull();
  });
});
