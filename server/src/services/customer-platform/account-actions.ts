import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { activityLog, chatPublications, type Db } from "@paperclipai/db";
import { logActivity } from "../activity-log.js";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import { projectSafeChatPublication } from "../chat-publication-projection.js";
import { normalizeAccountId, CustomerDbQueryError, type CustomerDbQueryService } from "./queries.js";
import type { DatabaseConnectionService } from "./connections.js";
import type { SupportToolContext } from "./support-tools.js";
import {
  ACTION_ID,
  PlatformApiError,
  actionById,
  type LocalizedText,
  type PlatformAction,
  type PlatformApiConnectionService,
  type PlatformProfile,
  type SelfServiceChange,
} from "./platform-api.js";
import { senderPhoneDigits, singleSender, verifyAccountOwner, wakeSenders, type OwnerCheck, type OwnerRefusalReason, type WakeSender } from "./owner-verification.js";
import { staffLookup, type StaffLookup } from "./staff-approval.js";
import { roleRoutingOf } from "../chat-channels/role-routing.js";

/**
 * The customer account_action tool (also accepted under its old name): list,
 * request, confirm. Which settings may change, their labels and warnings, how
 * the owner is looked up and what an account is called all come from the
 * company's platform profile.
 *
 * - list: the account's current values of the allowed settings (anyone in the client group).
 * - request: the sender of the wake message must be the account's verified
 *   owner. Paperclip itself posts the fixed confirmation question to the chat
 *   (the normal outbound publication path; the model never supplies or alters
 *   the wording) and records a pending action bound to the conversation, the
 *   sender's chat principal, the setting, the value and that outbound message,
 *   valid 10 minutes. A new request cancels any older pending action of the
 *   conversation; only the latest one can be confirmed.
 * - confirm: the run must be woken only by messages from the same owner, sent
 *   after the posted question, and the last one's whole text must be a plain
 *   yes (yes, ok, نعم, تمام, ...). "no"/"لا" cancels; anything else changes
 *   nothing. The owner is checked again, then the platform applies the change with
 *   requestId = confirmationId, so a repeated confirm returns the first result.
 *
 * Every request, confirm, cancel and refusal is in the activity log, without
 * phone numbers. The account always comes from the conversation's client group.
 */

export const ACCOUNT_ACTION_REQUESTED = "account_action.requested";
export const ACCOUNT_ACTION_CONFIRMED = "account_action.confirmed";
export const ACCOUNT_ACTION_CANCELLED = "account_action.cancelled";
export const ACCOUNT_ACTION_REFUSED = "account_action.refused";
export const ACCOUNT_ACTION_FAILED = "account_action.failed";
export const ACCOUNT_ACTION_ENTITY = "account_action";
export const CONFIRMATION_TTL_MS = 10 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INPUT_KEYS = new Set(["action", "setting", "value", "confirmationId"]);
/** Staff mode also takes the account the team member names; customer mode never does. */
const STAFF_INPUT_KEYS = new Set([...INPUT_KEYS, "accountId"]);

export class AccountActionError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "AccountActionError";
  }
}

export type PromptLanguage = "en" | "ar";

export interface PendingAccountAction {
  confirmationId: string;
  accountId: string;
  conversationId: string;
  senderPrincipalId: string;
  requestCommentId: string;
  requestedAt: string;
  expiresAt: string;
  setting: string;
  value: boolean;
  /** The owner's manager id; 0 when staff approved. */
  managerId: number;
  /** Set when linked staff (not the account owner) made the request. */
  staffUserId?: string;
  /** The question Paperclip posted to the chat, and when. */
  promptPublicationId: string;
  promptedAt: string;
  language: PromptLanguage;
}

export interface ConfirmedAccountAction {
  confirmationId: string;
  conversationId: string;
  senderPrincipalId: string;
  result: SelfServiceChange;
}

/** Where pending, cancelled and confirmed actions live; the default is the activity log. */
export interface AccountActionStore {
  savePending(context: SupportToolContext, pending: PendingAccountAction): Promise<void>;
  findPending(companyId: string, confirmationId: string): Promise<PendingAccountAction | null>;
  /** The most recent request of the conversation (cancelled or not). */
  latestPending(companyId: string, conversationId: string): Promise<PendingAccountAction | null>;
  saveCancelled(context: SupportToolContext, confirmationId: string, details: { reason: string; conversationId: string }): Promise<void>;
  isCancelled(companyId: string, confirmationId: string): Promise<boolean>;
  saveConfirmed(context: SupportToolContext, confirmed: ConfirmedAccountAction & { managerId: number; staffUserId?: string; accountId: string }): Promise<void>;
  findConfirmed(companyId: string, confirmationId: string): Promise<ConfirmedAccountAction | null>;
  audit(context: SupportToolContext, action: string, entityId: string, details: Record<string, unknown>): Promise<void>;
}

export function activityLogAccountActionStore(db: Db): AccountActionStore {
  async function audit(context: SupportToolContext, action: string, entityId: string, details: Record<string, unknown>) {
    await logActivity(db, {
      companyId: context.companyId,
      actorType: "agent",
      actorId: context.agentId,
      agentId: context.agentId,
      runId: context.runId,
      issueId: context.issue.id,
      action,
      entityType: ACCOUNT_ACTION_ENTITY,
      entityId,
      details,
    });
  }
  async function latest(companyId: string, confirmationId: string, action: string): Promise<Record<string, unknown> | null> {
    const [row] = await db
      .select({ details: activityLog.details })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.entityType, ACCOUNT_ACTION_ENTITY),
        eq(activityLog.entityId, confirmationId),
        eq(activityLog.action, action),
      ))
      .orderBy(desc(activityLog.createdAt))
      .limit(1);
    return (row?.details as Record<string, unknown> | null) ?? null;
  }
  return {
    audit,
    async savePending(context, pending) {
      await audit(context, ACCOUNT_ACTION_REQUESTED, pending.confirmationId, { ...pending });
    },
    async findPending(companyId, confirmationId) {
      return parsePending(await latest(companyId, confirmationId, ACCOUNT_ACTION_REQUESTED));
    },
    async latestPending(companyId, conversationId) {
      const [row] = await db
        .select({ details: activityLog.details })
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, ACCOUNT_ACTION_ENTITY),
          eq(activityLog.action, ACCOUNT_ACTION_REQUESTED),
          sql`${activityLog.details} ->> 'conversationId' = ${conversationId}`,
        ))
        .orderBy(desc(activityLog.createdAt))
        .limit(1);
      return parsePending((row?.details as Record<string, unknown> | null) ?? null);
    },
    async saveCancelled(context, confirmationId, details) {
      await audit(context, ACCOUNT_ACTION_CANCELLED, confirmationId, { ...details });
    },
    async isCancelled(companyId, confirmationId) {
      return (await latest(companyId, confirmationId, ACCOUNT_ACTION_CANCELLED)) !== null;
    },
    async saveConfirmed(context, confirmed) {
      await audit(context, ACCOUNT_ACTION_CONFIRMED, confirmed.confirmationId, { ...confirmed });
    },
    async findConfirmed(companyId, confirmationId) {
      const details = await latest(companyId, confirmationId, ACCOUNT_ACTION_CONFIRMED);
      if (!details || typeof details.conversationId !== "string" || typeof details.senderPrincipalId !== "string" || !details.result) return null;
      return { confirmationId, conversationId: details.conversationId, senderPrincipalId: details.senderPrincipalId, result: details.result as SelfServiceChange };
    },
  };
}

function parsePending(details: Record<string, unknown> | null): PendingAccountAction | null {
  if (!details) return null;
  const { confirmationId, accountId, conversationId, senderPrincipalId, requestCommentId, requestedAt, expiresAt, setting, value, managerId, staffUserId, promptPublicationId, promptedAt, language } = details;
  if (typeof confirmationId !== "string" || typeof accountId !== "string" || typeof conversationId !== "string" || typeof senderPrincipalId !== "string"
    || typeof requestCommentId !== "string" || typeof requestedAt !== "string" || typeof expiresAt !== "string" || typeof setting !== "string" || !ACTION_ID.test(setting)
    || typeof value !== "boolean" || typeof managerId !== "number" || typeof promptPublicationId !== "string" || typeof promptedAt !== "string"
    || (language !== "en" && language !== "ar") || (staffUserId !== undefined && typeof staffUserId !== "string")) return null;
  return {
    confirmationId, accountId, conversationId, senderPrincipalId, requestCommentId, requestedAt, expiresAt, setting, value, managerId,
    ...(typeof staffUserId === "string" ? { staffUserId } : {}),
    promptPublicationId, promptedAt, language,
  };
}

/** "ل" + the noun without its article: الأكاديمية -> لأكاديمية, الحساب -> لحساب. */
export function arabicForNoun(noun: string): string {
  const bare = noun.trim().replace(/^ال/u, "");
  return `ل${bare}`;
}

/**
 * The fixed question Paperclip posts, in English and Arabic, from the
 * company's action label and warning. The model never supplies or edits it.
 */
export function confirmationSentence(
  action: PlatformAction,
  value: boolean,
  accountName: string | null,
  noun: LocalizedText,
  /** Staff mode: the account the team member named, used when there is no name. */
  accountId?: string | null,
): { en: string; ar: string; warning: LocalizedText | null } {
  const label = action.label;
  const where = accountName ? ` for ${accountName}` : accountId ? ` for ${noun.en} ${accountId}` : "";
  const whereAr = accountName ? ` ${arabicForNoun(noun.ar)} ${accountName}` : accountId ? ` ${arabicForNoun(noun.ar)} رقم ${accountId}` : "";
  const warning = (value ? action.warnings?.on : action.warnings?.off) ?? null;
  const en = `Do you confirm you want to turn ${value ? "ON" : "OFF"} ${label.en}${where}? ${warning ? `${warning.en} ` : ""}Reply "yes" to confirm or "no" to cancel.`;
  const ar = `هل تؤكد ${value ? "تشغيل" : "إيقاف"} ${label.ar}${whereAr}؟ ${warning ? `${warning.ar} ` : ""}اكتب "نعم" للتأكيد أو "لا" للإلغاء.`;
  return { en, ar, warning };
}

const ARABIC_LETTER = /[؀-ۿݐ-ݿࢠ-ࣿ]/;

export function promptLanguage(text: string | null | undefined): PromptLanguage {
  return ARABIC_LETTER.test(text ?? "") ? "ar" : "en";
}

const YES_WORDS = new Set(["yes", "y", "ok", "okay", "confirm", "نعم", "ايوه", "أيوه", "تمام", "موافق"]);
const NO_WORDS = new Set(["no", "لا"]);

/**
 * Whether a reply is a plain yes or no: the whole text, trimmed, case-insensitive,
 * punctuation, symbols, Arabic diacritics and leading @mentions ignored.
 */
export function replyIntent(text: string | null | undefined): "yes" | "no" | "other" {
  const normalized = String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^\s*(?:@\S+\s*)+/u, "")
    .replace(/[ً-ٰٟـ]/gu, "")
    .replace(/[\p{P}\p{S}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (YES_WORDS.has(normalized)) return "yes";
  if (NO_WORDS.has(normalized)) return "no";
  return "other";
}

/** Customer-safe refusal and set-up wording; {noun} is the company's account noun. */
export const ACCOUNT_ACTION_MESSAGES = {
  notOwner: "Only the {noun}'s verified owner can change settings from here, from the WhatsApp number saved on the owner's account. Offer to file a request for the team instead (file_customer_request).",
  noActions: "No settings are set up to be changed from here for this {noun}. Offer to file a request for the team instead (file_customer_request).",
  ownerLookupMissing: "Changes are not set up yet: owner verification for this {noun} is not configured, so settings cannot be changed from here. Offer to file a request for the team.",
  noDataSource: "Owner verification is not set up yet, so settings cannot be changed from here. Offer to file a request for the team.",
  notLinked: "No {noun} is linked to this conversation yet; the team will need to answer.",
  notAvailable: "That setting is not available for this {noun}",
  unknownSetting: "That setting cannot be changed from here.",
  senderHasNoNumber: "WhatsApp did not share this sender's number, so the owner cannot be verified.",
  managerNotVerified: "The owner account's mobile number is not verified, or the account is inactive.",
  ambiguousMatch: "More than one owner account matches this number; the team must check it.",
  noMatch: "This number is not the {noun} owner's verified number.",
  notStaff: "Only a linked team member with an allowed role can change settings from here (and staff approval must be turned on for the company). Offer to file a request for the team instead (file_customer_request).",
  accountRequired: "Give the {noun} id (accountId) to read or change its settings.",
} as const;

function message(key: keyof typeof ACCOUNT_ACTION_MESSAGES, noun: string): string {
  return ACCOUNT_ACTION_MESSAGES[key].replaceAll("{noun}", noun);
}

function refusal(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { status: "refused", code, message, ...extra };
}

export interface AccountActionInput {
  action: "list" | "request" | "confirm";
  /** Staff mode only: the account the team member named (validated). */
  accountId?: string;
  setting?: string;
  value?: boolean;
  confirmationId?: string;
}

export function parseAccountActionInput(raw: Record<string, unknown>, profile: Pick<PlatformProfile, "actions">, mode: "customer" | "staff" = "customer"): AccountActionInput {
  // Nothing else is accepted: in particular no wording for the question, and no account in customer mode.
  const keys = mode === "staff" ? STAFF_INPUT_KEYS : INPUT_KEYS;
  if (Object.keys(raw).some((key) => !keys.has(key)))
    throw new AccountActionError("invalid_input", mode === "staff" ? "Only action, accountId, setting, value and confirmationId are accepted." : "Only action, setting, value and confirmationId are accepted.");
  const accountId = mode === "staff" && raw.accountId !== undefined ? normalizeAccountId(raw.accountId) : undefined;
  const action = raw.action;
  if (action !== "list" && action !== "request" && action !== "confirm") throw new AccountActionError("invalid_action", "action must be 'list', 'request' or 'confirm'.");
  if (raw.setting !== undefined && !actionById(profile, raw.setting)) throw new AccountActionError("unknown_setting", ACCOUNT_ACTION_MESSAGES.unknownSetting);
  if (raw.value !== undefined && typeof raw.value !== "boolean") throw new AccountActionError("invalid_value", "value must be true or false.");
  if (raw.confirmationId !== undefined && (typeof raw.confirmationId !== "string" || !UUID.test(raw.confirmationId)))
    throw new AccountActionError("invalid_confirmation", "confirmationId is not one this tool issued.");
  return {
    action,
    ...(accountId !== undefined ? { accountId } : {}),
    ...(raw.setting !== undefined ? { setting: raw.setting as string } : {}),
    ...(raw.value !== undefined ? { value: raw.value as boolean } : {}),
    ...(raw.confirmationId !== undefined ? { confirmationId: raw.confirmationId as string } : {}),
  };
}

/** Posts Paperclip's own message to the conversation and returns the outbound publication. */
export type PromptPublisher = (context: SupportToolContext, input: { confirmationId: string; text: string }) => Promise<{ publicationId: string; createdAt: Date }>;

/** The normal outbound path: a pending chat publication the publication worker delivers. */
export function chatPromptPublisher(db: Db): PromptPublisher {
  return async (context, input) => {
    if (!context.conversation) throw new AccountActionError("no_conversation", "This run is not answering a customer conversation.");
    const conversation = context.conversation;
    const rows = await db.transaction(async (tx) => {
      await notifyChatPublicationWork(tx);
      return tx
        .insert(chatPublications)
        .values({
          companyId: context.companyId,
          endpointId: conversation.endpointId,
          conversationId: conversation.id,
          issueId: context.issue.id,
          idempotencyKey: `account-action:${input.confirmationId}`,
          payload: projectSafeChatPublication({ classification: "external", source: "safe_milestone", text: input.text }),
          state: "pending",
        })
        .onConflictDoNothing()
        .returning({ id: chatPublications.id, createdAt: chatPublications.createdAt });
    });
    const row = rows[0];
    if (!row) throw new AccountActionError("prompt_failed", "The confirmation question could not be sent; try again.");
    return { publicationId: row.id, createdAt: row.createdAt };
  };
}

export interface AccountActionDeps {
  connections: Pick<DatabaseConnectionService, "academyDataSourceId">;
  queries: Pick<CustomerDbQueryService, "run">;
  platformApi: Pick<PlatformApiConnectionService, "client" | "accountCountryCode" | "profile">;
  store?: AccountActionStore;
  publishPrompt?: PromptPublisher;
  senders?: (context: SupportToolContext) => Promise<WakeSender[]>;
  staff?: StaffLookup;
  now?: () => Date;
  newId?: () => string;
}

export function accountActionService(db: Db, deps: AccountActionDeps) {
  const store = deps.store ?? activityLogAccountActionStore(db);
  const publishPrompt = deps.publishPrompt ?? chatPromptPublisher(db);
  const senders = deps.senders ?? ((context: SupportToolContext) => wakeSenders(db, context));
  const staff = deps.staff ?? staffLookup(db);
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  const staffMode = (context: SupportToolContext) => context.mode === "staff";

  /** Customer mode: the conversation's client group, never an argument. Staff mode: the validated accountId. */
  function accountOf(context: SupportToolContext, profile: PlatformProfile, input: AccountActionInput): string {
    if (staffMode(context)) {
      if (!input.accountId) throw new AccountActionError("account_required", message("accountRequired", profile.accountNoun.en));
      return input.accountId;
    }
    if (!context.clientGroup) throw new CustomerDbQueryError("account_not_linked", message("notLinked", profile.accountNoun.en));
    return normalizeAccountId(context.clientGroup.academyId);
  }

  async function ownerOf(context: SupportToolContext, profile: PlatformProfile, accountId: string, sender: WakeSender | null) {
    const [databaseId, accountCountryCode] = await Promise.all([
      deps.connections.academyDataSourceId(context.companyId),
      deps.platformApi.accountCountryCode(context.companyId),
    ]);
    return verifyAccountOwner(deps.queries, {
      companyId: context.companyId,
      databaseId,
      actor: { agentId: context.agentId, runId: context.runId, issueId: context.issue.id },
      accountId,
      sender,
      ownerLookupSql: profile.ownerLookupSql,
      accountCountryCode,
    });
  }

  /**
   * Who may approve: the account's verified owner first; otherwise, when the
   * company turned staff approval on, linked staff with an allowed role. Staff
   * still need a phone number (the platform keeps its last four digits).
   */
  async function approverOf(context: SupportToolContext, profile: PlatformProfile, accountId: string, sender: WakeSender): Promise<Approver> {
    // Staff mode: the sender must be staff; the account owner path is for client groups.
    if (staffMode(context)) return (await staffApprover(context, profile, sender)) ?? { kind: "none", reason: "not_staff" };
    let owner: OwnerCheck;
    try {
      owner = await ownerOf(context, profile, accountId, sender);
    } catch (error) {
      const fallback = await staffApprover(context, profile, sender);
      if (fallback) return fallback;
      throw error;
    }
    if (owner.owner) return { kind: "owner", managerId: owner.managerId, phone: owner.phone };
    return (await staffApprover(context, profile, sender)) ?? { kind: "none", reason: owner.reason };
  }

  async function staffApprover(context: SupportToolContext, profile: PlatformProfile, sender: WakeSender): Promise<Approver | null> {
    if (!profile.staffApproval.enabled) return null;
    const phone = senderPhoneDigits(sender);
    if (!phone || !/^[1-9]\d{7,14}$/.test(phone)) return null;
    // Allowed roles may name company membership roles or this channel's chat roles (roleRouting.memberRoles).
    const chatRoles = roleRoutingOf(context.conversation?.endpointSetup)?.memberRoles ?? {};
    const member = await staff({
      companyId: context.companyId, principalId: sender.principalId, roles: profile.staffApproval.roles,
      ...(Object.keys(chatRoles).length > 0 ? { chatRoles } : {}),
    });
    return member ? { kind: "staff", userId: member.userId, name: member.name, role: member.role, phone } : null;
  }

  async function refuse(context: SupportToolContext, entityId: string, code: string, details: Record<string, unknown>) {
    await store.audit(context, ACCOUNT_ACTION_REFUSED, entityId, { code, conversationId: context.conversation?.id ?? null, accountId: context.clientGroup?.academyId ?? null, ...(staffMode(context) ? { mode: "staff" } : {}), ...details });
  }

  async function list(context: SupportToolContext, profile: PlatformProfile, input: AccountActionInput) {
    const accountId = accountOf(context, profile, input);
    const client = await deps.platformApi.client(context.companyId);
    const answer = await client.settings(accountId);
    return {
      status: "ok",
      accountId,
      settings: Object.fromEntries(Object.entries(answer.settings).map(([id, state]) => [id, {
        ...state,
        label: actionById(profile, id)?.label.en ?? id,
      }])),
    };
  }

  async function request(context: SupportToolContext, profile: PlatformProfile, input: AccountActionInput) {
    // Customer mode: the client group's account, checked first as before. Staff mode: after a bare yes/no is handled below.
    const customerAccountId = staffMode(context) ? null : accountOf(context, profile, input);
    const noun = profile.accountNoun.en;
    if (!context.conversation) throw new AccountActionError("no_conversation", "This run is not answering a customer conversation.");
    const conversationId = context.conversation.id;
    const sender = singleSender(await senders(context), context);
    // A plain yes or no from the person who asked answers the open question,
    // even when the agent (a fresh run without the confirmationId) calls request.
    // The posted question is what they answered, so the model's setting and value are ignored.
    if (sender && replyIntent(sender.text) !== "other") {
      const open = await store.latestPending(context.companyId, conversationId);
      if (open && open.senderPrincipalId === sender.principalId) {
        const answered = (await store.findConfirmed(context.companyId, open.confirmationId)) !== null || (await store.isCancelled(context.companyId, open.confirmationId));
        if (!answered) return confirm(context, profile, { action: "confirm", confirmationId: open.confirmationId });
        // A repeated yes or no shortly after the question was answered changes nothing and needs no new reply.
        if (now().getTime() <= Date.parse(open.expiresAt))
          return { status: "already_answered", message: "That question was already answered and its result was already reported. Nothing changed. Do not repeat the result; reply only if they asked something new." };
      }
    }
    const accountId = customerAccountId ?? accountOf(context, profile, input);
    if (!input.setting || input.value === undefined) throw new AccountActionError("invalid_request", "A request needs setting and value.");
    const notApprover = staffMode(context) ? refusal("not_staff", message("notStaff", noun), { offerFileRequest: true }) : null;
    if (!sender) {
      await refuse(context, conversationId, "no_single_sender", { setting: input.setting, value: input.value, ...(staffMode(context) ? { accountId } : {}) });
      return notApprover ?? refusal("not_owner", message("notOwner", noun), { offerFileRequest: true });
    }
    const owner = await approverOf(context, profile, accountId, sender);
    if (owner.kind === "none") {
      await refuse(context, conversationId, owner.reason, { setting: input.setting, value: input.value, senderPrincipalId: sender.principalId, ...(staffMode(context) ? { accountId } : {}) });
      if (notApprover) return notApprover;
      if (owner.reason === "owner_lookup_not_configured")
        return refusal("not_set_up", message("ownerLookupMissing", noun), { offerFileRequest: true });
      if (owner.reason === "no_data_source")
        return refusal("unavailable", message("noDataSource", noun), { offerFileRequest: true });
      return refusal("not_owner", message("notOwner", noun), { offerFileRequest: true, reason: publicReason(owner.reason, noun) });
    }
    // Read the current value first: no question for a no-op or an unavailable setting.
    const client = await deps.platformApi.client(context.companyId);
    const current = (await client.settings(accountId)).settings[input.setting];
    if (current && current.available === false)
      return refusal("not_available", `${message("notAvailable", noun)}${current.note ? `: ${current.note}` : "."}`);
    if (current && current.value === input.value)
      return { status: "unchanged", setting: input.setting, value: input.value, message: "The setting already has that value; nothing to change." };

    // One open question per conversation: a new request cancels the previous one.
    const previous = await store.latestPending(context.companyId, conversationId);
    if (previous && !(await store.isCancelled(context.companyId, previous.confirmationId)) && !(await store.findConfirmed(context.companyId, previous.confirmationId)))
      await store.saveCancelled(context, previous.confirmationId, { reason: "superseded", conversationId });

    const requestedAt = now();
    const confirmationId = newId();
    const language = promptLanguage(sender.text);
    // Customer mode names the client group's account; staff mode names the account id the team member gave.
    const sentence = staffMode(context)
      ? confirmationSentence(actionById(profile, input.setting)!, input.value, null, profile.accountNoun, accountId)
      : confirmationSentence(actionById(profile, input.setting)!, input.value, context.clientGroup?.academyName ?? null, profile.accountNoun);
    // Paperclip posts the question itself; the model never supplies or edits it.
    const prompt = await publishPrompt(context, { confirmationId, text: sentence[language] });
    const pending: PendingAccountAction = {
      confirmationId,
      accountId,
      conversationId,
      senderPrincipalId: sender.principalId,
      requestCommentId: sender.commentId,
      requestedAt: requestedAt.toISOString(),
      expiresAt: new Date(requestedAt.getTime() + CONFIRMATION_TTL_MS).toISOString(),
      setting: input.setting,
      value: input.value,
      managerId: owner.kind === "owner" ? owner.managerId : 0,
      ...(owner.kind === "staff" ? { staffUserId: owner.userId } : {}),
      promptPublicationId: prompt.publicationId,
      promptedAt: prompt.createdAt.toISOString(),
      language,
    };
    await store.savePending(context, pending);
    return {
      status: "question_sent",
      approvedAs: owner.kind,
      confirmationId,
      expiresAt: pending.expiresAt,
      setting: input.setting,
      value: input.value,
      currentValue: current?.value ?? null,
      instructions:
        "The confirmation question has been posted to the chat for you. Do not repeat, rephrase or answer it. " +
        `End your turn with one short line asking ${owner.kind === "staff" ? "the team member who asked" : "the owner"} to answer the question above with yes or no. ` +
        "When they reply, call confirm (the confirmationId is optional: without it the conversation's open question is used); the reply itself is checked. Never act on anyone else's reply. It expires in 10 minutes.",
    };
  }

  async function confirm(context: SupportToolContext, profile: PlatformProfile, input: AccountActionInput) {
    // Staff mode: the account comes from the open request (a bare yes carries no id); a given id must match it.
    const accountId = staffMode(context) ? null : accountOf(context, profile, input);
    const noun = profile.accountNoun.en;
    if (!context.conversation) throw new AccountActionError("no_conversation", "This run is not answering a customer conversation.");
    const conversationId = context.conversation.id;
    // Without an id (a later run never has it), the conversation's latest question is the one answered.
    let confirmationId = input.confirmationId;
    if (!confirmationId) {
      const open = await store.latestPending(context.companyId, conversationId);
      if (!open) return refusal("no_open_question", "There is no open confirmation question in this conversation. Make a new request if the change is still wanted.");
      confirmationId = open.confirmationId;
    }
    const sender = singleSender(await senders(context), context);

    // Already applied: the same person in the same conversation gets the first result again.
    const done = await store.findConfirmed(context.companyId, confirmationId);
    if (done) {
      if (done.conversationId !== conversationId || !sender || done.senderPrincipalId !== sender.principalId)
        return refusal("confirmation_mismatch", "That confirmation belongs to someone else or another conversation.");
      return { status: "done", replayed: true, ...done.result, message: `${changeMessage(done.result, profile)} This was already reported; do not announce it again unless they ask.` };
    }

    const pending = await store.findPending(context.companyId, confirmationId);
    const accountMatches = pending !== null && (accountId !== null
      ? pending.accountId === accountId
      : input.accountId === undefined || pending.accountId === input.accountId);
    if (!pending || pending.conversationId !== conversationId || !accountMatches) {
      await refuse(context, confirmationId, "unknown_confirmation", {});
      return refusal("unknown_confirmation", "That confirmation is not one this conversation issued. Ask the owner again with a new request.");
    }
    // Only the conversation's latest request can be confirmed.
    const latest = await store.latestPending(context.companyId, conversationId);
    if (!latest || latest.confirmationId !== confirmationId) {
      await refuse(context, confirmationId, "superseded", {});
      return refusal("superseded", "A newer request replaced that one. Only the latest question can be confirmed.");
    }
    if (await store.isCancelled(context.companyId, confirmationId)) {
      await refuse(context, confirmationId, "cancelled", {});
      return refusal("cancelled", "That request was cancelled. Make a new request if the owner still wants the change.");
    }
    if ((input.setting !== undefined && input.setting !== pending.setting) || (input.value !== undefined && input.value !== pending.value)) {
      await refuse(context, confirmationId, "wrong_setting", { setting: input.setting ?? null, value: input.value ?? null });
      return refusal("wrong_setting", "That confirmation was for a different setting or value. Make a new request.");
    }
    if (now().getTime() > Date.parse(pending.expiresAt)) {
      await refuse(context, confirmationId, "expired", {});
      return refusal("expired", "The confirmation expired (10 minutes). Make a new request.");
    }
    // Only the requesting owner's own messages, after the posted question, may answer it.
    if (!sender || sender.principalId !== pending.senderPrincipalId) {
      await refuse(context, confirmationId, "other_sender", { senderPrincipalId: sender?.principalId ?? null });
      return refusal("other_sender", "Only the owner who asked can answer, in their own reply. Wait for the owner.");
    }
    if (sender.commentId === pending.requestCommentId || sender.commentCreatedAt.getTime() <= Date.parse(pending.promptedAt)) {
      await refuse(context, confirmationId, "no_reply_yet", {});
      return refusal("no_reply_yet", "The owner has not answered the posted question yet. Wait for their reply.");
    }
    const intent = replyIntent(sender.text);
    if (intent === "no") {
      await store.saveCancelled(context, confirmationId, { reason: "owner_declined", conversationId });
      return { status: "cancelled", setting: pending.setting, value: pending.value, message: "The owner said no; nothing was changed." };
    }
    if (intent !== "yes") {
      await refuse(context, confirmationId, "not_confirmed", {});
      return refusal("not_confirmed", "The owner's reply was not a plain yes or no, so nothing was changed. The question stays open until it expires; the owner can reply yes or no.");
    }
    // An admin may have removed the setting from the allow-list since the question was posted.
    if (!actionById(profile, pending.setting)) {
      await refuse(context, confirmationId, "unknown_setting", { setting: pending.setting });
      return refusal("unknown_setting", ACCOUNT_ACTION_MESSAGES.unknownSetting);
    }
    const owner = await approverOf(context, profile, pending.accountId, sender);
    const same = pending.staffUserId
      ? owner.kind === "staff" && owner.userId === pending.staffUserId
      : owner.kind === "owner" && owner.managerId === pending.managerId;
    if (!same || owner.kind === "none") {
      await refuse(context, confirmationId, owner.kind === "none" ? owner.reason : "approver_changed", {});
      return staffMode(context)
        ? refusal("not_staff", message("notStaff", noun), { offerFileRequest: true })
        : refusal("not_owner", message("notOwner", noun), { offerFileRequest: true });
    }
    const client = await deps.platformApi.client(context.companyId);
    let result: SelfServiceChange;
    try {
      result = await client.change(pending.accountId, {
        setting: pending.setting,
        value: pending.value,
        requestId: confirmationId,
        actor: owner.kind === "staff"
          ? { kind: "staff", staffId: owner.userId, staffName: owner.name, phone: owner.phone }
          : { managerId: owner.managerId, phone: owner.phone },
      });
    } catch (error) {
      const code = error instanceof PlatformApiError ? error.code : "failed";
      await store.audit(context, ACCOUNT_ACTION_FAILED, confirmationId, { code, setting: pending.setting, value: pending.value, accountId: pending.accountId, conversationId });
      // These close the confirmation: a later attempt needs a new request (and a new requestId).
      if (code === "upstream_unavailable" || code === "request_conflict" || code === "not_owner" || code === "staff_not_allowed" || code === "website_disabled")
        await store.saveCancelled(context, confirmationId, { reason: code, conversationId });
      throw error;
    }
    await store.saveConfirmed(context, {
      confirmationId, conversationId, senderPrincipalId: sender.principalId, accountId: pending.accountId, result,
      managerId: owner.kind === "owner" ? owner.managerId : 0,
      ...(owner.kind === "staff" ? { staffUserId: owner.userId } : {}),
    });
    return { status: "done", replayed: false, ...result, message: changeMessage(result, profile) };
  }

  return {
    async run(context: SupportToolContext, rawArgs: Record<string, unknown>): Promise<Record<string, unknown>> {
      const profile = await deps.platformApi.profile(context.companyId);
      // No allowed settings: the feature is off for this company.
      if (profile.actions.length === 0)
        return refusal("not_set_up", message("noActions", profile.accountNoun.en), { offerFileRequest: true });
      const input = parseAccountActionInput(rawArgs, profile, context.mode === "staff" ? "staff" : "customer");
      if (input.action === "list") return list(context, profile, input);
      if (input.action === "request") return request(context, profile, input);
      return confirm(context, profile, input);
    },
  };
}

export type AccountActionService = ReturnType<typeof accountActionService>;

/** Who approved a change: the account owner, linked staff, or nobody (with the owner check's reason). */
type Approver =
  | { kind: "owner"; managerId: number; phone: string }
  | { kind: "staff"; userId: string; name: string; role: string; phone: string }
  | { kind: "none"; reason: OwnerRefusalReason | "not_staff" };

/** A reason the agent may relay; never which number was compared. */
function publicReason(reason: OwnerRefusalReason | "not_staff", noun: string): string {
  switch (reason) {
    case "sender_has_no_number":
      return message("senderHasNoNumber", noun);
    case "manager_not_verified":
      return message("managerNotVerified", noun);
    case "ambiguous_match":
      return message("ambiguousMatch", noun);
    default:
      return message("noMatch", noun);
  }
}

function changeMessage(result: SelfServiceChange, profile: Pick<PlatformProfile, "actions">): string {
  const label = actionById(profile, result.setting)?.label.en ?? result.setting;
  const head = result.changed ? `Done: ${label} is now ${result.value ? "on" : "off"}.` : `${label} was already ${result.value ? "on" : "off"}; nothing changed.`;
  const effects = result.sideEffects.map((effect) => effect.note ?? `${effect.key} changed from ${String(effect.from)} to ${String(effect.to)}`);
  return [head, ...effects].join(" ");
}

/** Errors the tool may show the model: our own codes and fixed messages only. */
export function accountActionErrorMessage(error: unknown): string | null {
  if (error instanceof AccountActionError) return error.message;
  if (error instanceof PlatformApiError) return error.message;
  return null;
}
