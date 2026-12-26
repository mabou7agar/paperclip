import { memo, useEffect, useRef, type ReactNode } from "react";
import { MessageCircle } from "lucide-react";
import type { Agent, AttentionItem } from "@paperclipai/shared";
import { AttentionCloseMenu, AttentionForOtherGate } from "@/components/AttentionCloseMenu";
import { BudgetAlertActions, FailedRunActions } from "@/components/AttentionInlineVerbs";
import { AttentionInteractionResolver } from "@/components/AttentionInteractionResolver";
import { AttentionObligationEvidence } from "@/components/AttentionObligationEvidence";
import { ApprovalResolver, ExpandedImages, JoinRequestResolver } from "@/components/AttentionQueueRow";
import { DecisionCardFooter } from "@/components/DecisionCardFooter";
import { DecisionResolver } from "@/components/DecisionResolver";
import { SimpleDecision } from "@/components/SimpleDecision";
import { StalledReviewActions } from "@/components/StalledReviewActions";
import { Button } from "@/components/ui/button";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { attentionDetailImages, attentionTaskRef, decideByLabel, isInlineResolvable } from "@/lib/attention";
import type { CompanyUserProfile } from "@/lib/company-members";
import { answersAtOnce, waitingText, type WaitingText } from "@/lib/for-you";
import { readIssueReviewPolicyMetadata } from "@/lib/review-policy";
import { Link } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";

/** The question and its one line of context, said once. */
function Ask({ text }: { text: WaitingText }) {
  return (
    <div className={cn("space-y-1", ANALYTICS_MASK_CLASS)}>
      <h3 dir="auto" className="text-base font-semibold text-foreground">{text.ask}</h3>
      {text.context && <p dir="auto" className="line-clamp-3 text-sm text-muted-foreground">{text.context}</p>}
      {text.todo && <p dir="auto" className="text-sm text-foreground">{text.todo}</p>}
    </div>
  );
}

/**
 * One waiting card on the For you screen: task and age, the question, one line
 * of context, the answers. Every answer goes through the same resolver as on
 * the Decisions page, in its plainest form (`SimpleDecision`).
 */
export const ForYouCard = memo(function ForYouCard({
  item, companyId, open, onOpen, onDismiss, onSnooze, onWithdraw, onTransfer, closing = false,
  agentMap, currentUserId, userLabelMap, userProfileMap, evidence, onAskAbout,
}: {
  item: AttentionItem;
  companyId: string;
  /** Shows a longer form. Cards with one row of buttons always show it. */
  open: boolean;
  onOpen: (item: AttentionItem) => void;
  onDismiss: (item: AttentionItem) => void;
  onSnooze: (item: AttentionItem, until: string) => void;
  onWithdraw: (item: AttentionItem, reason: string) => void;
  onTransfer: (item: AttentionItem, userId: string) => void;
  closing?: boolean;
  agentMap: Map<string, Agent>;
  currentUserId: string | null;
  userLabelMap: ReadonlyMap<string, string>;
  userProfileMap?: ReadonlyMap<string, CompanyUserProfile>;
  evidence?: readonly AttentionItem[];
  onAskAbout: (item: AttentionItem) => void;
}) {
  const task = attentionTaskRef(item);
  const text = waitingText(item, (id) => agentMap.get(id)?.name ?? null);
  const images = attentionDetailImages(item);
  const inline = isInlineResolvable(item);
  const showAnswers = inline && (open || answersAtOnce(item));
  const passedBy = item.audience?.transferredByUserId;

  // The tapped button is replaced by the form, so the form takes the focus.
  const body = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (!showAnswers || !opened.current) return;
    opened.current = false;
    body.current?.focus({ preventScroll: true });
  }, [showAnswers]);

  return (
    <article
      id={`attention-row-${item.id}`}
      data-attention-row
      data-attention-source={item.sourceKind}
      className="min-w-0 scroll-mt-4 rounded-xl border border-border bg-card px-4 pb-4"
    >
      <div className="flex min-h-11 items-center gap-1 text-xs text-muted-foreground">
        <p className="min-w-0 flex-1 truncate">
          {task?.identifier && <>
            {task.href
              ? <Link to={task.href} className="inline-flex min-h-11 min-w-11 items-center font-medium hover:text-foreground">{task.identifier}</Link>
              : <span className="font-medium">{task.identifier}</span>}
            {" · "}
          </>}
          <time dateTime={item.activityAt}>{timeAgo(item.activityAt)}</time>
          {item.decideBy && <> · {decideByLabel(item.decideBy)}</>}
          {passedBy && <> · from {userLabelMap.get(passedBy) ?? "a teammate"}</>}
        </p>
        <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" aria-label={`Ask about this: ${text.ask}`} onClick={() => onAskAbout(item)}>
          <MessageCircle className="size-4" aria-hidden="true" />
          Ask
        </Button>
        <div className="-me-2" data-attention-menu>
          <AttentionCloseMenu
            item={item}
            currentUserId={currentUserId}
            userLabelMap={userLabelMap}
            userProfileMap={userProfileMap}
            onWithdraw={onWithdraw}
            onArchive={onDismiss}
            onSnooze={onSnooze}
            onTransfer={onTransfer}
            busy={closing}
          />
        </div>
      </div>
      <SimpleDecision>
        <div ref={body} tabIndex={-1} className="space-y-3 outline-none">
          {showAnswers ? (
            <AttentionForOtherGate item={item} currentUserId={currentUserId} userLabelMap={userLabelMap}>
              <Answers item={item} companyId={companyId} agentMap={agentMap} currentUserId={currentUserId} userLabelMap={userLabelMap}
                ask={<Ask text={text} />} />
            </AttentionForOtherGate>
          ) : <Ask text={text} />}
          {images.length > 0 && <ExpandedImages images={images} issueHref={task?.href ?? item.subject.href} />}
          <AttentionObligationEvidence item={item} evidence={evidence} />
          {!showAnswers && (
            <DecisionCardFooter>
              {inline
                ? <Button type="button" onClick={() => { opened.current = true; onOpen(item); }}>{text.action}</Button>
                : item.subject.href ? <Button asChild><Link to={item.subject.href}>{text.action}</Link></Button> : null}
            </DecisionCardFooter>
          )}
        </div>
      </SimpleDecision>
    </article>
  );
});

function Answers({ item, companyId, agentMap, currentUserId, userLabelMap, ask }: {
  item: AttentionItem;
  companyId: string;
  agentMap: Map<string, Agent>;
  currentUserId: string | null;
  userLabelMap: ReadonlyMap<string, string>;
  ask: ReactNode;
}) {
  switch (item.sourceKind) {
    // These two say their own question from the full record.
    case "issue_thread_interaction": {
      const issueId = (item.subject.metadata?.issueId as string | undefined) ?? item.relatedIssue?.id;
      if (!issueId) return ask;
      return <AttentionInteractionResolver presentation="coordinator-decision" audienceStated placeholder={ask}
        companyId={companyId} issueId={issueId} interactionId={item.subject.id} initialInteraction={item.interaction}
        agentMap={agentMap} currentUserId={currentUserId} userLabelMap={userLabelMap} />;
    }
    case "decision":
      return <DecisionResolver companyId={companyId} decisionId={item.subject.id} originIssue={item.relatedIssue} agentMap={agentMap} leading={null} placeholder={ask} />;
    case "approval":
      return <>{ask}<ApprovalResolver item={item} companyId={companyId} toggle={null} presentation="card" /></>;
    case "join_request":
      return <>{ask}<JoinRequestResolver item={item} companyId={companyId} toggle={null} presentation="card" /></>;
    case "failed_run":
      return <>{ask}<FailedRunActions item={item} companyId={companyId} presentation="card" /></>;
    case "budget_alert":
      return <>{ask}<BudgetAlertActions item={item} companyId={companyId} presentation="card" /></>;
    case "review":
      return <>{ask}<StalledReviewActions issueId={item.subject.id} companyId={companyId} presentation="card" approveLabel="Mark as done"
        reviewPolicy={readIssueReviewPolicyMetadata(item.subject.metadata)} /></>;
    default:
      return ask;
  }
}
