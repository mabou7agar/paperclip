import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { activityLog, chatPublications, type Db } from "@paperclipai/db";
import { logActivity } from "../activity-log.js";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import { projectSafeChatPublication } from "../chat-publication-projection.js";
import { normalizeAcademyId, OsarhQueryError, type OsarhQueryService } from "./queries.js";
import type { DatabaseConnectionService } from "./connections.js";
import type { SupportToolContext } from "./support-tools.js";
import {
  OSARH_API_ACTOR_SOURCE,
  OsarhApiError,
  SELF_SERVICE_SETTING_LABELS,
  isSelfServiceSettingId,
  type OsarhApiConnectionService,
  type SelfServiceChange,
  type SelfServiceSettingId,
} from "./osarh-api.js";
import { singleSender, verifyAcademyOwner, wakeSenders, type OwnerRefusalReason, type WakeSender } from "./owner-verification.js";

/**
 * The customer academy_action tool: list, request, confirm.
 *
 * - list: the academy's current self-service settings (anyone in the client group).
 * - request: the sender of the wake message must be the academy's verified
 *   owner. Paperclip itself posts the fixed confirmation question to the chat
 *   (the normal outbound publication path; the model never supplies or alters
 *   the wording) and records a pending action bound to the conversation, the
 *   sender's chat principal, the setting, the value and that outbound message,
 *   valid 10 minutes. A new request cancels any older pending action of the
 *   conversation; only the latest one can be confirmed.
 * - confirm: the run must be woken only by messages from the same owner, sent
 *   after the posted question, and the last one's whole text must be a plain
 *   yes (yes, ok, نعم, تمام, ...). "no"/"لا" cancels; anything else changes
 *   nothing. The owner is checked again, then OSARH applies the change with
 *   requestId = confirmationId, so a repeated confirm returns the first result.
 *
 * Every request, confirm, cancel and refusal is in the activity log, without
 * phone numbers. The academy always comes from the conversation's client group.
 */

export const ACADEMY_ACTION_REQUESTED = "academy_action.requested";
export const ACADEMY_ACTION_CONFIRMED = "academy_action.confirmed";
export const ACADEMY_ACTION_CANCELLED = "academy_action.cancelled";
export const ACADEMY_ACTION_REFUSED = "academy_action.refused";
export const ACADEMY_ACTION_FAILED = "academy_action.failed";
export const ACADEMY_ACTION_ENTITY = "academy_action";
export const CONFIRMATION_TTL_MS = 10 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INPUT_KEYS = new Set(["action", "setting", "value", "confirmationId"]);

export class AcademyActionError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "AcademyActionError";
  }
}

export type PromptLanguage = "en" | "ar";

export interface PendingAcademyAction {
  confirmationId: string;
  academyId: string;
  conversationId: string;
  senderPrincipalId: string;
  requestCommentId: string;
  requestedAt: string;
  expiresAt: string;
  setting: SelfServiceSettingId;
  value: boolean;
  managerId: number;
  /** The question Paperclip posted to the chat, and when. */
  promptPublicationId: string;
  promptedAt: string;
  language: PromptLanguage;
}

export interface ConfirmedAcademyAction {
  confirmationId: string;
  conversationId: string;
  senderPrincipalId: string;
  result: SelfServiceChange;
}

/** Where pending, cancelled and confirmed actions live; the default is the activity log. */
export interface AcademyActionStore {
  savePending(context: SupportToolContext, pending: PendingAcademyAction): Promise<void>;
  findPending(companyId: string, confirmationId: string): Promise<PendingAcademyAction | null>;
  /** The most recent request of the conversation (cancelled or not). */
  latestPending(companyId: string, conversationId: string): Promise<PendingAcademyAction | null>;
  saveCancelled(context: SupportToolContext, confirmationId: string, details: { reason: string; conversationId: string }): Promise<void>;
  isCancelled(companyId: string, confirmationId: string): Promise<boolean>;
  saveConfirmed(context: SupportToolContext, confirmed: ConfirmedAcademyAction & { managerId: number; academyId: string }): Promise<void>;
  findConfirmed(companyId: string, confirmationId: string): Promise<ConfirmedAcademyAction | null>;
  audit(context: SupportToolContext, action: string, entityId: string, details: Record<string, unknown>): Promise<void>;
}

export function activityLogAcademyActionStore(db: Db): AcademyActionStore {
  async function audit(context: SupportToolContext, action: string, entityId: string, details: Record<string, unknown>) {
    await logActivity(db, {
      companyId: context.companyId,
      actorType: "agent",
      actorId: context.agentId,
      agentId: context.agentId,
      runId: context.runId,
      issueId: context.issue.id,
      action,
      entityType: ACADEMY_ACTION_ENTITY,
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
        eq(activityLog.entityType, ACADEMY_ACTION_ENTITY),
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
      await audit(context, ACADEMY_ACTION_REQUESTED, pending.confirmationId, { ...pending });
    },
    async findPending(companyId, confirmationId) {
      return parsePending(await latest(companyId, confirmationId, ACADEMY_ACTION_REQUESTED));
    },
    async latestPending(companyId, conversationId) {
      const [row] = await db
        .select({ details: activityLog.details })
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, ACADEMY_ACTION_ENTITY),
          eq(activityLog.action, ACADEMY_ACTION_REQUESTED),
          sql`${activityLog.details} ->> 'conversationId' = ${conversationId}`,
        ))
        .orderBy(desc(activityLog.createdAt))
        .limit(1);
      return parsePending((row?.details as Record<string, unknown> | null) ?? null);
    },
    async saveCancelled(context, confirmationId, details) {
      await audit(context, ACADEMY_ACTION_CANCELLED, confirmationId, { ...details });
    },
    async isCancelled(companyId, confirmationId) {
      return (await latest(companyId, confirmationId, ACADEMY_ACTION_CANCELLED)) !== null;
    },
    async saveConfirmed(context, confirmed) {
      await audit(context, ACADEMY_ACTION_CONFIRMED, confirmed.confirmationId, { ...confirmed });
    },
    async findConfirmed(companyId, confirmationId) {
      const details = await latest(companyId, confirmationId, ACADEMY_ACTION_CONFIRMED);
      if (!details || typeof details.conversationId !== "string" || typeof details.senderPrincipalId !== "string" || !details.result) return null;
      return { confirmationId, conversationId: details.conversationId, senderPrincipalId: details.senderPrincipalId, result: details.result as SelfServiceChange };
    },
  };
}

function parsePending(details: Record<string, unknown> | null): PendingAcademyAction | null {
  if (!details) return null;
  const { confirmationId, academyId, conversationId, senderPrincipalId, requestCommentId, requestedAt, expiresAt, setting, value, managerId, promptPublicationId, promptedAt, language } = details;
  if (typeof confirmationId !== "string" || typeof academyId !== "string" || typeof conversationId !== "string" || typeof senderPrincipalId !== "string"
    || typeof requestCommentId !== "string" || typeof requestedAt !== "string" || typeof expiresAt !== "string" || !isSelfServiceSettingId(setting)
    || typeof value !== "boolean" || typeof managerId !== "number" || typeof promptPublicationId !== "string" || typeof promptedAt !== "string"
    || (language !== "en" && language !== "ar")) return null;
  return { confirmationId, academyId, conversationId, senderPrincipalId, requestCommentId, requestedAt, expiresAt, setting, value, managerId, promptPublicationId, promptedAt, language };
}

/** The fixed question Paperclip posts, in English and Arabic. The model never supplies or edits it. */
export function confirmationSentence(setting: SelfServiceSettingId, value: boolean, academyName: string | null): { en: string; ar: string; warning: { en: string; ar: string } | null } {
  const label = SELF_SERVICE_SETTING_LABELS[setting];
  const where = academyName ? ` for ${academyName}` : "";
  const whereAr = academyName ? ` لأكاديمية ${academyName}` : "";
  const warning = setting === "sms" && value === false
    ? {
        en: "Note: turning SMS off also turns off login by mobile number, and turning SMS back on later does not turn mobile login back on.",
        ar: "تنبيه: إيقاف الرسائل النصية يوقف أيضًا تسجيل الدخول برقم الجوال، وإعادة تشغيل الرسائل لاحقًا لا تعيد تفعيل الدخول بالجوال.",
      }
    : null;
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

const REFUSAL_MESSAGE =
  "Only the academy's verified owner can change settings from here, from the WhatsApp number saved on the owner's account. " +
  "Offer to file a request for the team instead (file_customer_request).";

function refusal(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { status: "refused", code, message, ...extra };
}

export interface AcademyActionInput {
  action: "list" | "request" | "confirm";
  setting?: SelfServiceSettingId;
  value?: boolean;
  confirmationId?: string;
}

export function parseAcademyActionInput(raw: Record<string, unknown>): AcademyActionInput {
  // Nothing else is accepted: in particular no wording for the question.
  if (Object.keys(raw).some((key) => !INPUT_KEYS.has(key))) throw new AcademyActionError("invalid_input", "Only action, setting, value and confirmationId are accepted.");
  const action = raw.action;
  if (action !== "list" && action !== "request" && action !== "confirm") throw new AcademyActionError("invalid_action", "action must be 'list', 'request' or 'confirm'.");
  if (raw.setting !== undefined && !isSelfServiceSettingId(raw.setting)) throw new AcademyActionError("unknown_setting", "That setting cannot be changed from here.");
  if (raw.value !== undefined && typeof raw.value !== "boolean") throw new AcademyActionError("invalid_value", "value must be true or false.");
  if (raw.confirmationId !== undefined && (typeof raw.confirmationId !== "string" || !UUID.test(raw.confirmationId)))
    throw new AcademyActionError("invalid_confirmation", "confirmationId is not one this tool issued.");
  return {
    action,
    ...(raw.setting !== undefined ? { setting: raw.setting as SelfServiceSettingId } : {}),
    ...(raw.value !== undefined ? { value: raw.value as boolean } : {}),
    ...(raw.confirmationId !== undefined ? { confirmationId: raw.confirmationId as string } : {}),
  };
}

/** Posts Paperclip's own message to the conversation and returns the outbound publication. */
export type PromptPublisher = (context: SupportToolContext, input: { confirmationId: string; text: string }) => Promise<{ publicationId: string; createdAt: Date }>;

/** The normal outbound path: a pending chat publication the publication worker delivers. */
export function chatPromptPublisher(db: Db): PromptPublisher {
  return async (context, input) => {
    if (!context.conversation) throw new AcademyActionError("no_conversation", "This run is not answering a customer conversation.");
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
          idempotencyKey: `academy-action:${input.confirmationId}`,
          payload: projectSafeChatPublication({ classification: "external", source: "safe_milestone", text: input.text }),
          state: "pending",
        })
        .onConflictDoNothing()
        .returning({ id: chatPublications.id, createdAt: chatPublications.createdAt });
    });
    const row = rows[0];
    if (!row) throw new AcademyActionError("prompt_failed", "The confirmation question could not be sent; try again.");
    return { publicationId: row.id, createdAt: row.createdAt };
  };
}

export interface AcademyActionDeps {
  connections: Pick<DatabaseConnectionService, "academyDataSourceId">;
  queries: Pick<OsarhQueryService, "run">;
  osarhApi: Pick<OsarhApiConnectionService, "client" | "academyCountryCode">;
  store?: AcademyActionStore;
  publishPrompt?: PromptPublisher;
  senders?: (context: SupportToolContext) => Promise<WakeSender[]>;
  now?: () => Date;
  newId?: () => string;
}

export function academyActionService(db: Db, deps: AcademyActionDeps) {
  const store = deps.store ?? activityLogAcademyActionStore(db);
  const publishPrompt = deps.publishPrompt ?? chatPromptPublisher(db);
  const senders = deps.senders ?? ((context: SupportToolContext) => wakeSenders(db, context));
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  function academyOf(context: SupportToolContext): string {
    if (!context.clientGroup) throw new OsarhQueryError("academy_not_linked", "No academy is linked to this conversation yet; the team will need to answer.");
    return normalizeAcademyId(context.clientGroup.academyId);
  }

  async function ownerOf(context: SupportToolContext, academyId: string, sender: WakeSender | null) {
    const [databaseId, academyCountryCode] = await Promise.all([
      deps.connections.academyDataSourceId(context.companyId),
      deps.osarhApi.academyCountryCode(context.companyId),
    ]);
    return verifyAcademyOwner(deps.queries, {
      companyId: context.companyId,
      databaseId,
      actor: { agentId: context.agentId, runId: context.runId, issueId: context.issue.id },
      academyId,
      sender,
      academyCountryCode,
    });
  }

  async function refuse(context: SupportToolContext, entityId: string, code: string, details: Record<string, unknown>) {
    await store.audit(context, ACADEMY_ACTION_REFUSED, entityId, { code, conversationId: context.conversation?.id ?? null, academyId: context.clientGroup?.academyId ?? null, ...details });
  }

  async function list(context: SupportToolContext) {
    const academyId = academyOf(context);
    const client = await deps.osarhApi.client(context.companyId);
    const answer = await client.settings(academyId);
    return {
      status: "ok",
      academyId,
      settings: Object.fromEntries(Object.entries(answer.settings).map(([id, state]) => [id, {
        ...state,
        label: SELF_SERVICE_SETTING_LABELS[id as SelfServiceSettingId].en,
      }])),
    };
  }

  async function request(context: SupportToolContext, input: AcademyActionInput) {
    const academyId = academyOf(context);
    if (!context.conversation) throw new AcademyActionError("no_conversation", "This run is not answering a customer conversation.");
    const conversationId = context.conversation.id;
    if (!input.setting || input.value === undefined) throw new AcademyActionError("invalid_request", "A request needs setting and value.");
    const sender = singleSender(await senders(context), context);
    if (!sender) {
      await refuse(context, conversationId, "no_single_sender", { setting: input.setting, value: input.value });
      return refusal("not_owner", REFUSAL_MESSAGE, { offerFileRequest: true });
    }
    const owner = await ownerOf(context, academyId, sender);
    if (!owner.owner) {
      await refuse(context, conversationId, owner.reason, { setting: input.setting, value: input.value, senderPrincipalId: sender.principalId });
      if (owner.reason === "no_data_source")
        return refusal("unavailable", "Owner verification is not set up yet, so settings cannot be changed from here. Offer to file a request for the team.", { offerFileRequest: true });
      return refusal("not_owner", REFUSAL_MESSAGE, { offerFileRequest: true, reason: publicReason(owner.reason) });
    }
    // Read the current value first: no question for a no-op or an unavailable setting.
    const client = await deps.osarhApi.client(context.companyId);
    const current = (await client.settings(academyId)).settings[input.setting];
    if (current && current.available === false)
      return refusal("not_available", `That setting is not available for this academy${current.note ? `: ${current.note}` : "."}`);
    if (current && current.value === input.value)
      return { status: "unchanged", setting: input.setting, value: input.value, message: "The setting already has that value; nothing to change." };

    // One open question per conversation: a new request cancels the previous one.
    const previous = await store.latestPending(context.companyId, conversationId);
    if (previous && !(await store.isCancelled(context.companyId, previous.confirmationId)) && !(await store.findConfirmed(context.companyId, previous.confirmationId)))
      await store.saveCancelled(context, previous.confirmationId, { reason: "superseded", conversationId });

    const requestedAt = now();
    const confirmationId = newId();
    const language = promptLanguage(sender.text);
    const sentence = confirmationSentence(input.setting, input.value, context.clientGroup?.academyName ?? null);
    // Paperclip posts the question itself; the model never supplies or edits it.
    const prompt = await publishPrompt(context, { confirmationId, text: sentence[language] });
    const pending: PendingAcademyAction = {
      confirmationId,
      academyId,
      conversationId,
      senderPrincipalId: sender.principalId,
      requestCommentId: sender.commentId,
      requestedAt: requestedAt.toISOString(),
      expiresAt: new Date(requestedAt.getTime() + CONFIRMATION_TTL_MS).toISOString(),
      setting: input.setting,
      value: input.value,
      managerId: owner.managerId,
      promptPublicationId: prompt.publicationId,
      promptedAt: prompt.createdAt.toISOString(),
      language,
    };
    await store.savePending(context, pending);
    return {
      status: "question_sent",
      confirmationId,
      expiresAt: pending.expiresAt,
      setting: input.setting,
      value: input.value,
      currentValue: current?.value ?? null,
      instructions:
        "The confirmation question has been posted to the chat for you. Do not repeat, rephrase or answer it. " +
        "End your turn with one short line asking the owner to answer the question above with yes or no. " +
        "When the owner replies, call confirm with this confirmationId; the reply itself is checked. Never act on anyone else's reply. It expires in 10 minutes.",
    };
  }

  async function confirm(context: SupportToolContext, input: AcademyActionInput) {
    const academyId = academyOf(context);
    if (!context.conversation) throw new AcademyActionError("no_conversation", "This run is not answering a customer conversation.");
    const conversationId = context.conversation.id;
    if (!input.confirmationId) throw new AcademyActionError("invalid_confirmation", "confirm needs the confirmationId from the request.");
    const confirmationId = input.confirmationId;
    const sender = singleSender(await senders(context), context);

    // Already applied: the same person in the same conversation gets the first result again.
    const done = await store.findConfirmed(context.companyId, confirmationId);
    if (done) {
      if (done.conversationId !== conversationId || !sender || done.senderPrincipalId !== sender.principalId)
        return refusal("confirmation_mismatch", "That confirmation belongs to someone else or another conversation.");
      return { status: "done", replayed: true, ...done.result, message: changeMessage(done.result) };
    }

    const pending = await store.findPending(context.companyId, confirmationId);
    if (!pending || pending.conversationId !== conversationId || pending.academyId !== academyId) {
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
    const owner = await ownerOf(context, academyId, sender);
    if (!owner.owner || owner.managerId !== pending.managerId) {
      await refuse(context, confirmationId, owner.owner ? "owner_changed" : owner.reason, {});
      return refusal("not_owner", REFUSAL_MESSAGE, { offerFileRequest: true });
    }
    const client = await deps.osarhApi.client(context.companyId);
    let result: SelfServiceChange;
    try {
      result = await client.change(academyId, {
        setting: pending.setting,
        value: pending.value,
        requestId: confirmationId,
        actor: { source: OSARH_API_ACTOR_SOURCE, managerId: owner.managerId, phone: owner.phone },
      });
    } catch (error) {
      const code = error instanceof OsarhApiError ? error.code : "failed";
      await store.audit(context, ACADEMY_ACTION_FAILED, confirmationId, { code, setting: pending.setting, value: pending.value, academyId, conversationId });
      // These close the confirmation: a later attempt needs a new request (and a new requestId).
      if (code === "upstream_unavailable" || code === "request_conflict" || code === "not_owner" || code === "website_disabled")
        await store.saveCancelled(context, confirmationId, { reason: code, conversationId });
      throw error;
    }
    await store.saveConfirmed(context, { confirmationId, conversationId, senderPrincipalId: sender.principalId, managerId: owner.managerId, academyId, result });
    return { status: "done", replayed: false, ...result, message: changeMessage(result) };
  }

  return {
    async run(context: SupportToolContext, rawArgs: Record<string, unknown>): Promise<Record<string, unknown>> {
      const input = parseAcademyActionInput(rawArgs);
      if (input.action === "list") return list(context);
      if (input.action === "request") return request(context, input);
      return confirm(context, input);
    },
  };
}

export type AcademyActionService = ReturnType<typeof academyActionService>;

/** A reason the agent may relay; never which number was compared. */
function publicReason(reason: OwnerRefusalReason): string {
  switch (reason) {
    case "sender_has_no_number":
      return "WhatsApp did not share this sender's number, so the owner cannot be verified.";
    case "manager_not_verified":
      return "The owner account's mobile number is not verified, or the account is inactive.";
    case "ambiguous_match":
      return "More than one owner account matches this number; the team must check it.";
    default:
      return "This number is not the academy owner's verified number.";
  }
}

function changeMessage(result: SelfServiceChange): string {
  const label = SELF_SERVICE_SETTING_LABELS[result.setting].en;
  const head = result.changed ? `Done: ${label} is now ${result.value ? "on" : "off"}.` : `${label} was already ${result.value ? "on" : "off"}; nothing changed.`;
  const effects = result.sideEffects.map((effect) => effect.note ?? `${effect.key} changed from ${String(effect.from)} to ${String(effect.to)}`);
  return [head, ...effects].join(" ");
}

/** Errors the tool may show the model: our own codes and fixed messages only. */
export function academyActionErrorMessage(error: unknown): string | null {
  if (error instanceof AcademyActionError) return error.message;
  if (error instanceof OsarhApiError) return error.message;
  return null;
}
