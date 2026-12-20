import { quietChatCloseMinutes } from "./quiet-close.js";
import { isRestrictedCustomerAgent } from "../restricted-agents.js";
import { lockPhotonCompanyMutation } from "./imessage-photon/company-retirement.js";
import { notifyChatCompanyAuthorityChange } from "../chat-run-milestone-notifications.js";
import { whatsAppCustomerRateLimit, whatsAppUnknownSenderPolicy } from "./whatsapp/customers.js";
import { supportsChatCommunicationInstructions } from "../chat-communication-guidance.js";
import { chatConnectionTransport } from "./provider-catalog.js";
import type { ConnectionManagementContext } from "../connection-management.js";
import { slackSetupState } from "./slack/setup.js";
import {
  assertChatExecutionDefaultsAccess,
  normalizeChatExecutionDefaultsForProvider,
} from "../chat-execution-defaults.js";

import type { EndpointRow } from "./runtime-types.js";

import { chatCredentialMutationLease } from "../chat-credential-mutation-lease.js";

import { slackChatRegistrationService, slackRegistrationProjection } from "../chat-slack-registration.js";
import { chatSlackRegistrations } from "@paperclipai/db";

import { defaultSlackAppConfiguration } from "@paperclipai/shared";
import {
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  and,
  desc,
  eq,
  ne,
  sql,
} from "drizzle-orm";
import { preparedStatement } from "../prepared-statements.js";

import type { Db } from "@paperclipai/db";

import {
  agents,
  chatEndpoints,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import type {
  ChatAdapterCapabilities,
  ChatEndpoint,
  ChatProvider,
  ChatRoleRouting,
  CreateChatEndpointInput,
  UpdateChatEndpointInput,
} from "@paperclipai/shared";
import {
  isAgentStatusInvokable,
  isUuidLike,
} from "@paperclipai/shared";

import {
  badRequest,
  conflict,
  notFound,
  unprocessable,
} from "../../errors.js";

import {
  logActivity,
} from "../activity-log.js";

import type { EndpointRecord } from "./runtime-types.js";
import { roleRoutingOf } from "./role-routing.js";
import { activeNonViewerMembers } from "./known-people.js";
type ChatEndpointsOptions = {
  endpointRecord: (endpointId: string) => Promise<EndpointRecord | null>;
  CAPABILITIES: Record<ChatProvider, ChatAdapterCapabilities>;
  PROVIDER_LABELS: Record<ChatProvider, string>;
  withCredentialMutationLease: ReturnType<typeof chatCredentialMutationLease>;
  getPublicBaseUrl: () => string | null;
  getWebhookPublicBaseUrl: () => string | null;
  slackRegistration: Pick<ReturnType<typeof slackChatRegistrationService>, "cleanup" | "managerGrants">;
};
const listActiveEndpointsStatement = preparedStatement((db) =>
  db
    .select({
      endpoint: chatEndpoints,
      assignedAgentName: agents.name,
      connectionName: toolConnections.name,
      applicationId: toolConnections.applicationId,
      credentialSecretRefs: toolConnections.credentialSecretRefs,
    })
    .from(chatEndpoints)
    .innerJoin(
      agents,
      and(
        eq(agents.id, chatEndpoints.assignedAgentId),
        eq(agents.companyId, chatEndpoints.companyId),
      ),
    )
    .innerJoin(
      toolConnections,
      and(
        eq(toolConnections.id, chatEndpoints.connectionId),
        eq(toolConnections.companyId, chatEndpoints.companyId),
      ),
    )
    .where(
      and(
        eq(chatEndpoints.companyId, sql.placeholder("companyId")),
        ne(chatEndpoints.status, "archived"),
      ),
    )
    .orderBy(desc(chatEndpoints.updatedAt))
    .prepare("chat_endpoints_list_active"),
);

export function createChatEndpoints(db: Db, options: ChatEndpointsOptions) {
  const { endpointRecord, CAPABILITIES, PROVIDER_LABELS, withCredentialMutationLease, getPublicBaseUrl, getWebhookPublicBaseUrl } = options;


function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

function providerSetupState(
  endpoint: Pick<
    EndpointRow,
    | "provider"
    | "providerAccountId"
    | "publicId"
    | "status"
    | "setup"
    | "botUsername"
  >,
  publicBaseUrl: string | null,
  assignedAgentName?: string | null,
) {
  const path = endpoint.provider === "speko" ? `/api/voice-webhooks/${endpoint.publicId}/tools` : `/api/chat-webhooks/${endpoint.publicId}/${endpoint.provider}`;
  const webhookUrl = publicBaseUrl ? `${publicBaseUrl}${path}` : null;
  const step = endpoint.status === "active" ? "complete" : endpoint.setup.step;
  const rotationId: unknown = Reflect.get(endpoint.setup, "credentialRotationId");
  switch (endpoint.provider) {
    case "speko":
      return { step, providerUrl: "https://platform.speko.ai/", webhookUrl } as const;
    case "imessage-photon": return { step, providerUrl: "https://photon.codes/", testStartedAt: endpoint.setup.testStartedAt } as const;
    case "whatsapp": return { step, providerUrl: "https://web.whatsapp.com/", testStartedAt: endpoint.setup.testStartedAt } as const;
    case "agentmail": return endpoint.setup;
    case "slack": {
      return slackSetupState({ endpoint, webhookUrl, step, assignedAgentName });
    }
    case "github":
      return {
        step,
        github: endpoint.setup.github,
        testStartedAt: endpoint.setup.testStartedAt,
        testSkipped: endpoint.setup.testSkipped,
        authorizationUrl: "https://github.com/settings/apps/new",
        providerUrl: "https://github.com/settings/installations",
        webhookUrl,
        webhookVerifiedAt: endpoint.setup.webhookVerifiedAt ?? null,
        credentialRotationId: typeof rotationId === "string" && isUuidLike(rotationId) ? rotationId : null,
      } as const;
    case "discord":
      return {
        step,
        authorizationUrl: "https://discord.com/developers/applications",
        providerUrl: endpoint.providerAccountId
          ? `https://discord.com/channels/${encodeURIComponent(endpoint.providerAccountId)}`
          : "https://discord.com/channels/@me",
        webhookUrl,
      } as const;
    case "microsoft-teams":
      return {
        step,
        authorizationUrl: "https://dev.teams.microsoft.com/apps",
        providerUrl: "https://teams.microsoft.com/",
        messagingEndpoint: webhookUrl,
      } as const;
    case "telegram":
      return {
        step,
        testStartedAt: endpoint.setup.testStartedAt ?? null,
        testSkipped: endpoint.setup.testSkipped,
        webhookVerifiedAt: endpoint.setup.webhookVerifiedAt ?? null,
        telegramTransport: endpoint.setup.telegramTransport ?? null,
        providerUrl: endpoint.botUsername
          ? `https://t.me/${encodeURIComponent(endpoint.botUsername)}`
          : "https://t.me/BotFather",
        webhookUrl,
      } as const;
  }
}

  function serializeEndpoint(
    row: Awaited<ReturnType<typeof endpointRecord>>,
  ): ChatEndpoint {
    if (!row) throw notFound("Chat endpoint not found");
    const endpoint = row.endpoint;
    return {
      id: endpoint.id,
      companyId: endpoint.companyId,
      connectionId: endpoint.connectionId,
      publicationMode: endpoint.publicationMode,
      externalExecutionPolicy: endpoint.externalExecutionPolicy,
      provider: endpoint.provider,
      publicId: endpoint.publicId,
      status: endpoint.status,
      deploymentMode: endpoint.deploymentMode,
      assignedAgentId: endpoint.assignedAgentId,
      assignedAgentName: row.assignedAgentName,
      sponsorUserId: endpoint.sponsorUserId,
      providerAccountId: endpoint.providerAccountId,
      providerAccountLabel: endpoint.providerAccountLabel,
      botExternalId: endpoint.botExternalId,
      botUsername: endpoint.botUsername,
      botLabel: endpoint.botDisplayName ?? row.assignedAgentName,
      botAvatarUrl: endpoint.botAvatarUrl,
      communicationInstructions: endpoint.communicationInstructions,
      executionDefaults: normalizeChatExecutionDefaultsForProvider(endpoint.provider, endpoint.executionDefaults),
      ...(endpoint.provider === "imessage-photon" && endpoint.botExternalId ? { photonAllocation: endpoint.botExternalId.startsWith("photon-project:") ? "shared" as const : "dedicated" as const } : {}),
      allowDirectMessages: endpoint.allowDirectMessages,
      requireAtMention: endpoint.requireAtMention,
      allowGroupChats: endpoint.allowGroupChats,
      allowUnlinkedPeople: endpoint.allowUnlinkedPeople,
      replyMode: "subscribed",
      capabilities: endpoint.capabilities,
      setup: {
        ...providerSetupState(
          endpoint,
          getWebhookPublicBaseUrl(),
          row.assignedAgentName,
        ),
        ...(endpoint.provider === "telegram" ? { ownerCardPush: endpoint.setup?.ownerCardPush !== false } : {}),
        ...(endpoint.provider === "whatsapp"
          ? {
              ownerCardPush: endpoint.setup?.ownerCardPush !== false,
              whatsAppUnknownSenders: whatsAppUnknownSenderPolicy(endpoint),
              whatsAppCustomerRateLimit: whatsAppCustomerRateLimit(endpoint.setup),
            }
          : {}),
        quietChatCloseMinutes: quietChatCloseMinutes(endpoint.setup) ?? 0,
        ...(endpoint.provider === "whatsapp" || endpoint.provider === "telegram"
          ? {
              answerClientGroups: endpoint.setup?.answerClientGroups !== false,
              customerAgentId: endpoint.setup?.customerAgentId ?? null,
              customerRequestAssigneeAgentId: endpoint.setup?.customerRequestAssigneeAgentId ?? null,
              roleRouting: roleRoutingOf(endpoint.setup),
            }
          : {}),
        ...(endpoint.provider === "github"
          ? {
              webhookSecretConfigured: row.credentialSecretRefs.some(
                (ref) => ref.configPath === "credentials.webhookSecret",
              ),
            }
          : endpoint.provider === "speko" ? {
              webhookSecretConfigured: row.credentialSecretRefs.some(
                (ref) => ref.configPath === "credentials.signingSecret",
              ),
            } : {}),
      },
      healthMessage: endpoint.healthMessage,
      lastError: endpoint.lastError,
      lastActivityAt: iso(endpoint.lastEventAt),
      lastPublicationAt: iso(endpoint.lastPublicationAt),
      activatedAt: iso(endpoint.activatedAt),
      createdAt: endpoint.createdAt.toISOString(),
      updatedAt: endpoint.updatedAt.toISOString(),
    };
  }

  async function list(companyId: string) {
    const rows = await listActiveEndpointsStatement(db).execute({ companyId });
    return rows.map((row) => serializeEndpoint(row));
  }

  async function get(endpointId: string) {
    const result = serializeEndpoint(await endpointRecord(endpointId));
    if (result.provider === "slack") {
      const [registration] = await db.select().from(chatSlackRegistrations).where(eq(chatSlackRegistrations.endpointId, endpointId));
      result.setup.slackRegistration = registration ? slackRegistrationProjection(registration) : undefined;
      const publicOrigin = getPublicBaseUrl();
      result.setup.slackOAuthCallbackUri = publicOrigin ? `${publicOrigin}/api/chat-slack/oauth/callback` : null;
    }
    return result;
  }

  async function create(
    companyId: string,
    input: CreateChatEndpointInput,
    actorUserId?: string | null,
    managementContext?: ConnectionManagementContext,
  ) {
    await managementContext?.reauthorize();
    if ((input.provider as string) === "agentmail") throw badRequest("Use the email inbox setup API for AgentMail");
    if ((input.slackApp || input.slackSetupMethod) && input.provider !== "slack") throw unprocessable("Slack app details only apply to Slack connections");
    if (input.slackSetupMethod === "managed" && options.slackRegistration.managerGrants.defaultMethod() !== "managed") throw conflict("Managed Slack setup is unavailable");
    const agent = await db
      .select({ id: agents.id, name: agents.name, status: agents.status })
      .from(agents)
      .where(
        and(
          eq(agents.companyId, companyId),
          eq(agents.id, input.assignedAgentId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!agent)
      throw unprocessable("The selected agent does not belong to this company");
    if (!isAgentStatusInvokable(agent.status)) {
      throw unprocessable(
        "The selected agent must be active before it can be connected to chat",
        {
          code: "chat_agent_not_invokable",
        },
      );
    }

    const endpointId = randomUUID();
    const publicId = randomBytes(32).toString("base64url");
    const applicationId = input.applicationId ?? randomUUID();
    const connectionId = randomUUID();
    const suffix = endpointId.slice(0, 8);
    const name = (
      input.name?.trim() || `${PROVIDER_LABELS[input.provider]} — ${agent.name}`
    ).slice(0, 145);
    await managementContext?.reauthorize();
      await db.transaction(async (tx) => {
      await lockPhotonCompanyMutation(tx, companyId, input.provider);
      if (input.applicationId) {
        const application = await tx
          .select({
            id: toolApplications.id,
            applicationKey: toolApplications.applicationKey,
            metadata: toolApplications.metadata,
            status: toolApplications.status,
          })
          .from(toolApplications)
          .where(
            and(
              eq(toolApplications.companyId, companyId),
              eq(toolApplications.id, input.applicationId),
            ),
          )
          .then((rows) => rows[0] ?? null);
        if (!application) throw notFound("App not found");
        const sourceTemplateKey =
          typeof application.metadata.sourceTemplateKey === "string"
            ? application.metadata.sourceTemplateKey
            : null;
        if (
          application.status === "archived" ||
          (application.applicationKey !== input.provider &&
            sourceTemplateKey !== input.provider)
        ) {
          throw unprocessable(
            `The selected App is not the ${PROVIDER_LABELS[input.provider]} connector`,
          );
        }
      } else {
        await tx.insert(toolApplications).values({
          id: applicationId,
          companyId,
          applicationKey: `chat:${input.provider}:${endpointId}`,
          name: `${name} ${suffix}`,
          description: `People talk to ${agent.name} through ${PROVIDER_LABELS[input.provider]}.`,
          type: "chat",
          status: "draft",
          metadata: { sourceTemplateKey: input.provider, purpose: "channel" },
          ownerUserId: actorUserId ?? null,
        });
      }
      await tx.insert(toolConnections).values({
        id: connectionId,
        companyId,
        applicationId,
        name,
        uid: `chat-${input.provider}-${endpointId}`,
        connectionKind: "managed",
        connectionPurpose: "channel",
        ownership: "customer",
        transport: chatConnectionTransport(input.provider),
        authKind: "api_key",
        credentialPolicy: "shared",
        status: "draft",
        enabled: false,
        config: { provider: input.provider },
        transportConfig: {},
        createdByUserId: actorUserId ?? null,
      });
      await tx.insert(chatEndpoints).values({
        id: endpointId,
        companyId,
        connectionId,
        provider: input.provider,
        publicId,
        assignedAgentId: agent.id,
        sponsorUserId: actorUserId ?? null,
        // Group chat is a broad Teams reach grant rather than a discovered
        // destination toggle. Keep it closed until the operator explicitly
        // enables that surface, even when this process is running against a
        // database created before the column default was hardened.
        requireAtMention: input.provider === "slack",
        allowGroupChats: !["microsoft-teams", "speko"].includes(input.provider),
        allowUnlinkedPeople: !["slack", "imessage-photon", "whatsapp", "speko"].includes(input.provider),
        capabilities: CAPABILITIES[input.provider],
        setup: {
          step: "provider_setup",
          ...(input.provider === "slack"
            ? { slackApp: input.slackApp ?? defaultSlackAppConfiguration(agent.name),
                command: (input.slackApp ?? defaultSlackAppConfiguration(agent.name)).command, slackSetupMethod: input.slackSetupMethod ?? options.slackRegistration.managerGrants.defaultMethod() }
            : {}),
        },
      });
    });
    await logActivity(db, {
      companyId,
      ...(managementContext?.audit ?? { actorType: "user" as const, actorId: actorUserId ?? "board" }),
      action: "chat_endpoint.created",
      entityType: "tool_connection",
      entityId: connectionId,
      details: {
        endpointId,
        provider: input.provider,
        assignedAgentId: agent.id,
      },
    });
    return get(endpointId);
  }

  async function update(
    endpointId: string,
    input: UpdateChatEndpointInput,
    actorUserId?: string | null,
    managementContext?: ConnectionManagementContext,
  ) {
    await managementContext?.reauthorize();
    const initial = await endpointRecord(endpointId);
    if (!initial) throw notFound("Chat endpoint not found");
    if (initial.endpoint.provider === "agentmail" && Object.keys(input).some((key) => key !== "executionDefaults")) throw badRequest("Use the email inbox API for AgentMail");
    await withCredentialMutationLease(
      initial.endpoint,
      async (credentialLease) => {
        // Reach changes share the provider-transport lane with publications.
        // Once a disable returns, no send that sampled the previous grant can
        // still begin or finish behind it.
        const existing = await endpointRecord(endpointId);
        if (!existing) throw notFound("Chat endpoint not found");
        const values: Partial<typeof chatEndpoints.$inferInsert> = {
          updatedAt: new Date(),
        };
        if (input.communicationInstructions !== undefined) {
          // Ours generalizes upstream's Slack/Telegram allow-list to every provider
          // whose guidance carries owner instructions (Slack and Telegram included).
          if (!supportsChatCommunicationInstructions(existing.endpoint.provider)) {
            throw unprocessable("Communication instructions are not supported for this connection type");
          }
          values.communicationInstructions = input.communicationInstructions;
        }
        if (input.slackSetupMethod === "managed" && options.slackRegistration.managerGrants.defaultMethod() !== "managed") throw conflict("Managed Slack setup is unavailable");
        if (input.slackSetupMethod && (existing.endpoint.provider !== "slack" || existing.endpoint.botExternalId || existing.endpoint.status !== "draft")) {
          throw conflict("Setup method can only change before connecting the app");
        }
        if (input.slackApp || input.slackSetupMethod) {
          const [registration] = await db.select().from(chatSlackRegistrations).where(eq(chatSlackRegistrations.endpointId, endpointId));
          if (registration && (registration.managerGrantId || registration.status !== "failed")) {
            if (registration.managerGrantId || input.slackSetupMethod === "managed" || input.slackApp || input.slackSetupMethod === "automatic") throw conflict("Slack app details are locked after creation starts");
            // Manual recovery fences pending authorization under the same credential lease.
            await options.slackRegistration.cleanup(endpointId, credentialLease);
          }
        }
        if (input.slackSetupMethod) {
          values.setup = { ...existing.endpoint.setup, slackSetupMethod: input.slackSetupMethod };
        }
        if (input.slackApp) {
          if (existing.endpoint.provider !== "slack") {
            throw unprocessable("Slack app details only apply to Slack connections");
          }
          if (existing.endpoint.status !== "draft" || existing.endpoint.botExternalId) {
            throw conflict("Slack app details can only be edited before connecting the app");
          }
          values.setup = {
            ...(values.setup ?? existing.endpoint.setup),
            slackApp: input.slackApp,
            command: input.slackApp.command,
          };
        }
        if (input.allowDirectMessages !== undefined)
          values.allowDirectMessages = input.allowDirectMessages;
        if (input.requireAtMention !== undefined) {
          if (existing.endpoint.provider !== "slack")
            throw unprocessable("Require at-mention only applies to Slack connections");
          values.requireAtMention = input.requireAtMention;
        }
        if (input.allowGroupChats && existing.endpoint.provider === "imessage-photon" && (!existing.endpoint.botExternalId || existing.endpoint.botExternalId.startsWith("photon-project:")))
          throw unprocessable("Photon shared channels support direct messages only; groups require a dedicated channel");
        if (input.allowGroupChats !== undefined)
          values.allowGroupChats = input.allowGroupChats;
        if (input.allowUnlinkedPeople !== undefined)
          values.allowUnlinkedPeople = input.allowUnlinkedPeople;
        if (input.ownerCardPush !== undefined) {
          if (existing.endpoint.provider !== "telegram" && existing.endpoint.provider !== "whatsapp")
            throw unprocessable("Owner card push only applies to Telegram and WhatsApp connections");
          values.setup = { ...(values.setup ?? existing.endpoint.setup), ownerCardPush: input.ownerCardPush };
        }
        // WhatsApp's unknown-sender policy is the provider-neutral unlinked-people
        // switch: "client" answers unlinked senders as restricted customers.
        if (input.whatsAppUnknownSenders !== undefined || input.whatsAppCustomerRateLimit !== undefined) {
          if (existing.endpoint.provider !== "whatsapp")
            throw unprocessable("Unknown-sender settings only apply to WhatsApp connections");
          if (input.whatsAppUnknownSenders !== undefined) {
            if (input.allowUnlinkedPeople !== undefined && input.allowUnlinkedPeople !== (input.whatsAppUnknownSenders === "client"))
              throw unprocessable("allowUnlinkedPeople and whatsAppUnknownSenders disagree");
            values.allowUnlinkedPeople = input.whatsAppUnknownSenders === "client";
          }
          if (input.whatsAppCustomerRateLimit !== undefined)
            values.setup = { ...(values.setup ?? existing.endpoint.setup), whatsAppCustomerRateLimit: input.whatsAppCustomerRateLimit };
        }
        if (input.answerClientGroups !== undefined) {
          if (existing.endpoint.provider !== "whatsapp" && existing.endpoint.provider !== "telegram")
            throw unprocessable("Client groups only apply to WhatsApp and Telegram connections");
          values.setup = { ...(values.setup ?? existing.endpoint.setup), answerClientGroups: input.answerClientGroups };
        }
        // The customer agent must be a restricted agent limited to the customer
        // tools: customer runs skip the sandbox only for such an agent.
        for (const field of ["customerAgentId", "customerRequestAssigneeAgentId"] as const) {
          const value = input[field];
          if (value === undefined) continue;
          if (existing.endpoint.provider !== "whatsapp" && existing.endpoint.provider !== "telegram")
            throw unprocessable("Customer agents only apply to WhatsApp and Telegram connections");
          if (value !== null) {
            const [agent] = await db
              .select({ id: agents.id, companyId: agents.companyId, adapterType: agents.adapterType, adapterConfig: agents.adapterConfig })
              .from(agents)
              .where(eq(agents.id, value));
            if (!agent || agent.companyId !== existing.endpoint.companyId) throw unprocessable("Agent not found in this company");
            if (field === "customerAgentId" && !isRestrictedCustomerAgent({ adapterType: agent.adapterType, adapterConfig: agent.adapterConfig as Record<string, unknown> }))
              throw unprocessable("The customer agent must be a restricted claude_local agent whose tools are limited to account_info, file_customer_request, account_action and ask_database_admin");
            if (field === "customerAgentId" && value === existing.endpoint.assignedAgentId)
              throw unprocessable("The customer agent must differ from the channel's assigned agent");
            if (field === "customerRequestAssigneeAgentId" && isRestrictedCustomerAgent({ adapterType: agent.adapterType, adapterConfig: agent.adapterConfig as Record<string, unknown> }))
              throw unprocessable("Customer requests must go to a team agent, not a restricted one");
          }
          values.setup = { ...(values.setup ?? existing.endpoint.setup), [field]: value };
        }
        // Role routing: each route and the support group agent must be an agent
        // the channel already serves; the database administrator a team
        // (unrestricted) agent of the company; every member an active member.
        if (input.roleRouting !== undefined) {
          if (existing.endpoint.provider !== "whatsapp" && existing.endpoint.provider !== "telegram")
            throw unprocessable("Role routing only applies to WhatsApp and Telegram connections");
          values.setup = { ...(values.setup ?? existing.endpoint.setup), roleRouting: input.roleRouting === null ? null : await validatedRoleRouting(existing.endpoint, values.setup ?? existing.endpoint.setup, input.roleRouting) };
        }
        // Stored on the channel; unset means the default, 0 means off.
        if (input.quietChatCloseMinutes !== undefined)
          values.setup = { ...(values.setup ?? existing.endpoint.setup), quietChatCloseMinutes: input.quietChatCloseMinutes ?? 0 };
        await managementContext?.reauthorize();
      await db.transaction(async (tx) => {
          await credentialLease.assertOwned(tx);
          if ((input.allowDirectMessages === true && !existing.endpoint.allowDirectMessages)
            || (input.allowGroupChats === true && !existing.endpoint.allowGroupChats)
            || (values.allowUnlinkedPeople === true && !existing.endpoint.allowUnlinkedPeople)
            || (input.answerClientGroups === true && existing.endpoint.setup?.answerClientGroups === false)
            || (input.customerAgentId !== undefined && input.customerAgentId !== (existing.endpoint.setup?.customerAgentId ?? null))
            || input.roleRouting !== undefined) {
            await notifyChatCompanyAuthorityChange(tx, { companyId: existing.endpoint.companyId });
          }
          if (input.executionDefaults !== undefined) {
            const normalizedExecutionDefaults = normalizeChatExecutionDefaultsForProvider(
              existing.endpoint.provider,
              input.executionDefaults,
            );
            await assertChatExecutionDefaultsAccess(db, {
              companyId: existing.endpoint.companyId,
              assigneeAgentId: values.assignedAgentId ?? existing.endpoint.assignedAgentId,
              actor: managementContext?.actor ?? { type: "board", userId: actorUserId, source: actorUserId ? "session" : "local_implicit" },
              defaults: normalizedExecutionDefaults,
            }, tx);
            values.executionDefaults = normalizedExecutionDefaults;
          }
          await tx
            .update(chatEndpoints)
            .set(values)
            .where(eq(chatEndpoints.id, endpointId));
          await logActivity(tx as unknown as Db, {
            companyId: existing.endpoint.companyId,
            ...(managementContext?.audit ?? { actorType: "user" as const, actorId: actorUserId ?? "board" }),
            action: "chat_endpoint.updated",
            entityType: "tool_connection",
            entityId: existing.endpoint.connectionId,
            details: { endpointId, fields: Object.keys(input) },
          });
          await credentialLease.assertOwned(tx);
        });
      },
    );
    return get(endpointId);
  }
  /** The role routing to store, after checking every agent and member against the company. */
  async function validatedRoleRouting(
    endpoint: EndpointRow,
    setup: { customerAgentId?: string | null } | null | undefined,
    input: NonNullable<UpdateChatEndpointInput["roleRouting"]>,
  ): Promise<ChatRoleRouting> {
    const companyId = endpoint.companyId;
    const customerAgentId = typeof setup?.customerAgentId === "string" ? setup.customerAgentId : null;
    const served = (agentId: string) => agentId === endpoint.assignedAgentId || agentId === customerAgentId;
    for (const [role, route] of Object.entries(input.routes)) {
      if (served(route.agentId)) continue;
      // Any other route must be an active team agent of this company (never a restricted customer agent).
      const [agent] = await db
        .select({ companyId: agents.companyId, status: agents.status, adapterType: agents.adapterType, adapterConfig: agents.adapterConfig })
        .from(agents)
        .where(eq(agents.id, route.agentId));
      if (!agent || agent.companyId !== companyId || agent.status === "terminated")
        throw unprocessable(`Route '${role}' must use the channel's assigned agent, its customer agent, or an active agent of this company`);
      if (isRestrictedCustomerAgent({ adapterType: agent.adapterType, adapterConfig: agent.adapterConfig as Record<string, unknown> }))
        throw unprocessable(`Route '${role}' must use a team agent, not a restricted one`);
    }
    if (input.supportGroupAgentId && !served(input.supportGroupAgentId))
      throw unprocessable("The support group agent must be the channel's assigned agent or its customer agent");
    if (input.databaseAdminAgentId) {
      const [agent] = await db
        .select({ companyId: agents.companyId, adapterType: agents.adapterType, adapterConfig: agents.adapterConfig })
        .from(agents)
        .where(eq(agents.id, input.databaseAdminAgentId));
      if (!agent || agent.companyId !== companyId) throw unprocessable("Database administrator agent not found in this company");
      if (isRestrictedCustomerAgent({ adapterType: agent.adapterType, adapterConfig: agent.adapterConfig as Record<string, unknown> }))
        throw unprocessable("The database administrator must be a team agent, not a restricted one");
      if (input.databaseAdminAgentId === customerAgentId) throw unprocessable("The database administrator must differ from the customer agent");
    }
    const userIds = [...new Set(Object.keys(input.memberRoles))];
    if (userIds.length > 0) {
      const members = await activeNonViewerMembers(db, companyId, userIds);
      const missing = userIds.filter((userId) => !members.has(userId));
      if (missing.length > 0) throw unprocessable(`${missing.length} member${missing.length === 1 ? " is" : "s are"} not an active, non-viewer member of this company: ${missing.slice(0, 5).join(", ")}`);
    }
    return {
      memberRoles: { ...input.memberRoles },
      routes: Object.fromEntries(Object.entries(input.routes).map(([role, route]) => [role, { agentId: route.agentId, mode: "staff" as const }])),
      supportGroupAgentId: input.supportGroupAgentId ?? null,
      databaseAdminAgentId: input.databaseAdminAgentId ?? null,
    };
  }

  return { list, get, create, update };
}
