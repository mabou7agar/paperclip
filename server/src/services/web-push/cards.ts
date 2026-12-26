import { createHash } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  approvals,
  companies,
  companyMemberships,
  issueApprovals,
  issues,
  issueThreadInteractions,
  webPushSubscriptions,
  type Db,
} from "@paperclipai/db";
import { RESPONSIBILITY_DASHBOARD_ORIGIN_KIND } from "@paperclipai/shared";
import { authorizationService, canActorReadApproval, type AuthorizationActor } from "../authorization.js";
import { activeIssueInteractionCondition } from "../issue-question-context.js";
import { chooseOwnerCardRecipients } from "../owner-card-push.js";

export type WebPushSourceKind = "issue_thread_interaction" | "approval";
export type WebPushSource = { companyId: string; sourceKind: WebPushSourceKind; sourceId: string };

/** A card that waits for a person now, with only what a notification may use. */
export type WaitingCard = WebPushSource & {
  companyPrefix: string;
  issueId: string | null;
  issueIdentifier: string | null;
  addresseeUserId: string | null;
  createdByUserId: string | null;
  label: "Question" | "Decision" | "Approval";
  text: string | null;
  /** About a secret, a login or access: say nothing about the content. */
  sensitive: boolean;
};

const SENSITIVE_PAYLOAD_KEYS = ["secretProposal", "connectionAuthorization", "projectGitAuthorization", "toolAction"];
/** Fails closed: a harmless card that matches only loses its preview line. */
const SENSITIVE_TEXT = /secret|passw|passcode|token|credential|(?:api|ssh|private|encryption|licen[cs]e)[ _-]?keys?|\baccess\b|permission|\blog ?in\b|\bsign ?in\b|oauth|authori[sz]|\b2fa\b|\botp\b|\bpin\b|bearer/i;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** What the card says it is about: its title, summary, questions and choices, not the attached detail. */
function headlines(title: string | null, summary: string | null, payload: Record<string, unknown>): string {
  const items = (value: unknown) => Array.isArray(value) ? value.map(record) : [];
  const choices = (value: unknown) => items(value).flatMap((option) => [option.label, option.title, option.description]);
  return [
    title, summary, payload.title, payload.summary, payload.prompt, payload.reason,
    ...choices(payload.options), ...choices(payload.items), ...choices(payload.tasks),
    ...items(payload.questions).flatMap((question) => [question.prompt, question.helpText, ...choices(question.options)]),
  ].filter((value) => typeof value === "string").join("\n");
}

export async function loadWaitingCard(db: Db, source: WebPushSource): Promise<WaitingCard | null> {
  return source.sourceKind === "approval" ? loadWaitingApproval(db, source) : loadWaitingInteraction(db, source);
}

async function loadWaitingInteraction(db: Db, source: WebPushSource): Promise<WaitingCard | null> {
  const [row] = await db
    .select({
      kind: issueThreadInteractions.kind,
      title: issueThreadInteractions.title,
      summary: issueThreadInteractions.summary,
      payload: issueThreadInteractions.payload,
      addresseeAgentId: issueThreadInteractions.addresseeAgentId,
      addresseeUserId: issueThreadInteractions.addresseeUserId,
      createdByUserId: issueThreadInteractions.createdByUserId,
      active: sql<boolean>`coalesce(${activeIssueInteractionCondition()}, false)`,
      issueId: issues.id,
      issueIdentifier: issues.identifier,
      issueOriginKind: issues.originKind,
      companyPrefix: companies.issuePrefix,
    })
    .from(issueThreadInteractions)
    .innerJoin(issues, and(eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, issueThreadInteractions.companyId)))
    .innerJoin(companies, eq(companies.id, issueThreadInteractions.companyId))
    .where(and(
      eq(issueThreadInteractions.companyId, source.companyId),
      eq(issueThreadInteractions.id, source.sourceId),
      eq(issueThreadInteractions.status, "pending"),
    ));
  if (!row || row.addresseeAgentId) return null;
  // The same cards the For you feed shows (see loadInteractionLane): optional
  // offers and questions already overtaken by a reply are not active.
  if (row.issueOriginKind === RESPONSIBILITY_DASHBOARD_ORIGIN_KIND) return null;
  if (row.kind !== "request_confirmation" && !row.active) return null;
  const payload = record(row.payload);
  const target = record(payload.target);
  if (target.type === "custom" && target.key === "native_completion_review") return null;
  const firstQuestion = Array.isArray(payload.questions) ? text(record(payload.questions[0]).prompt) : null;
  const line = firstQuestion ?? text(payload.prompt) ?? text(row.title) ?? text(row.summary);
  return {
    ...source,
    companyPrefix: row.companyPrefix,
    issueId: row.issueId,
    issueIdentifier: row.issueIdentifier,
    addresseeUserId: row.addresseeUserId,
    createdByUserId: row.createdByUserId,
    label: row.kind === "ask_user_questions" ? "Question" : "Decision",
    text: line,
    sensitive: row.kind === "connection_intent"
      || SENSITIVE_PAYLOAD_KEYS.some((key) => Boolean(payload[key]))
      || SENSITIVE_TEXT.test(headlines(row.title, row.summary, payload)),
  };
}

async function loadWaitingApproval(db: Db, source: WebPushSource): Promise<WaitingCard | null> {
  const [row] = await db
    .select({
      type: approvals.type,
      payload: approvals.payload,
      requestedByUserId: approvals.requestedByUserId,
      companyPrefix: companies.issuePrefix,
    })
    .from(approvals)
    .innerJoin(companies, eq(companies.id, approvals.companyId))
    .where(and(eq(approvals.companyId, source.companyId), eq(approvals.id, source.sourceId), eq(approvals.status, "pending")));
  if (!row) return null;
  const [issue] = await db
    .select({ id: issues.id, identifier: issues.identifier })
    .from(issueApprovals)
    .innerJoin(issues, eq(issues.id, issueApprovals.issueId))
    .where(and(eq(issueApprovals.companyId, source.companyId), eq(issueApprovals.approvalId, source.sourceId)))
    .orderBy(asc(issueApprovals.issueId))
    .limit(1);
  const payload = record(row.payload);
  return {
    ...source,
    companyPrefix: row.companyPrefix,
    issueId: issue?.id ?? null,
    issueIdentifier: issue?.identifier ?? null,
    addresseeUserId: null,
    createdByUserId: row.requestedByUserId,
    label: "Approval",
    text: text(payload.title) ?? text(payload.summary) ?? row.type.replaceAll("_", " "),
    sensitive: SENSITIVE_TEXT.test(headlines(row.type.replaceAll("_", " "), null, payload)),
  };
}

export function webPushActor(userId: string): AuthorizationActor {
  // Instance administration never widens what a person is notified about.
  return { type: "board", userId, source: "session", ignoreInstanceAdmin: true };
}

async function canReadCard(db: Db, card: WaitingCard, userId: string): Promise<boolean> {
  const actor = webPushActor(userId);
  if (card.sourceKind === "approval" && !await canActorReadApproval(db, actor, card.sourceId)) return false;
  if (!card.issueId) return true;
  const decision = await authorizationService(db).decide({
    actor,
    action: "issue:read",
    resource: { type: "issue", companyId: card.companyId, issueId: card.issueId },
  });
  return decision.allowed;
}

/** Membership, viewer, addressee, creator and task access, as they are now. */
export async function mayReceiveCard(db: Db, card: WaitingCard, userId: string): Promise<boolean> {
  const [member] = await db
    .select({ role: companyMemberships.membershipRole })
    .from(companyMemberships)
    .where(and(
      eq(companyMemberships.companyId, card.companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, userId),
      eq(companyMemberships.status, "active"),
    ));
  if (!member) return false;
  const candidate = { endpointId: "web-push", userId, membershipRole: member.role, confirmedAt: null };
  return chooseOwnerCardRecipients([candidate], card).length === 1 && canReadCard(db, card, userId);
}

/**
 * The one person this card goes to, by the same rule as Telegram cards: the
 * addressee, or for a card to the board the owner first, then admins, then
 * other members. People without a device or without task access are passed over.
 */
export async function chooseCardRecipient(db: Db, card: WaitingCard): Promise<string | null> {
  const rows = await db
    .select({
      userId: webPushSubscriptions.userId,
      membershipRole: companyMemberships.membershipRole,
      confirmedAt: sql<string>`min(${webPushSubscriptions.createdAt})`,
    })
    .from(webPushSubscriptions)
    .innerJoin(companyMemberships, and(
      eq(companyMemberships.companyId, card.companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, webPushSubscriptions.userId),
      eq(companyMemberships.status, "active"),
    ))
    .groupBy(webPushSubscriptions.userId, companyMemberships.membershipRole);
  let candidates = rows.map((row) => ({ ...row, endpointId: "web-push", confirmedAt: new Date(row.confirmedAt) }));
  while (candidates.length > 0) {
    const [chosen] = chooseOwnerCardRecipients(candidates, card);
    if (!chosen) return null;
    if (await canReadCard(db, card, chosen.userId)) return chosen.userId;
    candidates = candidates.filter((candidate) => candidate.userId !== chosen.userId);
  }
  return null;
}

/** Which of these cards no longer wait for an answer. */
export async function settledCards(db: Db, sources: readonly WebPushSource[]): Promise<WebPushSource[]> {
  const ids = (kind: WebPushSourceKind) => sources.filter((source) => source.sourceKind === kind).map((source) => source.sourceId);
  const [interactionIds, approvalIds] = [ids("issue_thread_interaction"), ids("approval")];
  const open = new Set<string>();
  if (interactionIds.length > 0) {
    for (const row of await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
      .where(and(inArray(issueThreadInteractions.id, interactionIds), eq(issueThreadInteractions.status, "pending")))) open.add(row.id);
  }
  if (approvalIds.length > 0) {
    for (const row of await db.select({ id: approvals.id }).from(approvals)
      .where(and(inArray(approvals.id, approvalIds), eq(approvals.status, "pending")))) open.add(row.id);
  }
  return sources.filter((source) => !open.has(source.sourceId));
}

/** Names the notification on the device, so a repeat replaces it instead of adding one. */
export function cardTag(source: Pick<WebPushSource, "sourceKind" | "sourceId">): string {
  return `card:${source.sourceKind}:${source.sourceId}`;
}

/** The push service keeps only the newest undelivered message per topic. */
export function cardTopic(source: Pick<WebPushSource, "sourceKind" | "sourceId">): string {
  return createHash("sha256").update(cardTag(source)).digest("base64url").slice(0, 32);
}

const BODY_MAX_LENGTH = 140;

function oneLine(value: string): string {
  const plain = value
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[`*_#>|~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const characters = [...plain];
  return characters.length <= BODY_MAX_LENGTH ? plain : `${characters.slice(0, BODY_MAX_LENGTH - 1).join("").trimEnd()}…`;
}

export type CardNotification = { title: string; body: string; url: string; tag: string };

export function cardNotification(card: WaitingCard): CardNotification {
  const params = new URLSearchParams({ card: `${card.sourceKind}:${card.sourceId}` });
  if (card.issueIdentifier) params.set("task", card.issueIdentifier);
  const url = `/${encodeURIComponent(card.companyPrefix)}/for-you?${params.toString()}`;
  const tag = cardTag(card);
  const line = card.sensitive ? "" : oneLine(card.text ?? "");
  if (!line) return { title: "A decision needs you", body: card.issueIdentifier ?? "Open Paperclip to see it.", url, tag };
  return {
    title: card.issueIdentifier ? `${card.label} for you · ${card.issueIdentifier}` : `${card.label} for you`,
    body: line,
    url,
    tag,
  };
}
