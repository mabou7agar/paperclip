import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown } from "lucide-react";
import type { Agent, AttentionItem } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { EmptyState } from "@/components/EmptyState";
import { AskAgent } from "@/components/for-you/AskAgent";
import { ForYouCard } from "@/components/for-you/ForYouCard";
import { ForYouNote, ForYouSection } from "@/components/for-you/ForYouSection";
import { FinishedRecently, HappeningNow, ListSkeleton, StuckTasks } from "@/components/for-you/HappeningNow";
import { NotificationSettingsLink, NotificationsPrompt } from "@/components/for-you/NotificationsPrompt";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { SignInAgainLink } from "@/components/SignInAgainLink";
import { Button } from "@/components/ui/button";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useAttentionCloseActions, useAttentionViewFeed } from "@/hooks/useAttentionViews";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { usePushNotifications } from "@/hooks/usePushNotifications";
import { isInlineResolvable } from "@/lib/attention";
import { attentionObligationEvidence, foldAttentionObligations } from "@/lib/attention-obligations";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { buildCompanyUserLabelMap, buildCompanyUserProfileMap } from "@/lib/company-members";
import { useConnectivity } from "@/lib/connectivity";
import { answersAtOnce, askSubject, parseCardParam, parseTaskParam, splitWaitingCards, type AskSubject } from "@/lib/for-you";
import { cardNotificationTag, closeAnsweredNotifications, updateAppBadge } from "@/lib/push-notifications";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useSearchParams } from "@/lib/router";

const CARD_STEP = 5;
/** Requests that name nobody are kept short, and come after Ask and Happening now. */
const UNASSIGNED_LIMIT = 3;
const NO_ITEMS: readonly AttentionItem[] = [];

export function ForYou() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => setBreadcrumbs([{ label: "For you" }]), [setBreadcrumbs]);
  if (!selectedCompanyId) return <EmptyState message="Select an organization to see what is waiting for you." />;
  // A company switch starts over: no open card, question or limit carries across.
  return <ForYouForCompany key={selectedCompanyId} companyId={selectedCompanyId} />;
}

function ForYouForCompany({ companyId }: { companyId: string }) {
  const { selectedCompany } = useCompany();
  const { userId } = useCoordinatorWorkspaceEnabled();
  const { status: connection } = useConnectivity();
  const push = usePushNotifications(companyId);

  const mineQuery = useAttentionViewFeed(companyId, "mine");
  const mineView = useQueryView(mineQuery);
  // Cards with no owner notify the company's owners too, so they are shown, apart from your own.
  const unassignedQuery = useAttentionViewFeed(companyId, "unassigned");
  const mineFeed = mineQuery.isPlaceholderData ? undefined : mineQuery.data;
  const unassignedFeed = unassignedQuery.isPlaceholderData ? undefined : unassignedQuery.data;

  const agentsQuery = useQuery(companyAgentsQuery(companyId));
  const agents = agentsQuery.data;
  const agentMap = useMemo(() => new Map<string, Agent>((agents ?? []).map((agent) => [agent.id, agent])), [agents]);
  const { data: directory } = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId),
    queryFn: () => accessApi.listUserDirectory(companyId),
  });
  const userLabelMap = useMemo(() => buildCompanyUserLabelMap(directory?.users), [directory?.users]);
  const userProfileMap = useMemo(() => buildCompanyUserProfileMap(directory?.users), [directory?.users]);

  // A closed card leaves at once and comes back if the server refuses.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => setHidden(new Set()), [mineFeed?.generatedAt]);
  const unhide = useCallback((item: AttentionItem) => {
    setHidden((previous) => new Set([...previous].filter((id) => id !== item.id)));
  }, []);
  const { close, transfer, closingItemId, transferringItemId } = useAttentionCloseActions(companyId, { userLabelMap, onCloseFailed: unhide });
  const closingId = closingItemId ?? transferringItemId;
  const hideAndClose = useCallback((request: Parameters<typeof close>[0]) => {
    setHidden((previous) => new Set(previous).add(request.item.id));
    close(request);
  }, [close]);
  const handleDismiss = useCallback((item: AttentionItem) => hideAndClose({ item, mode: "archive" }), [hideAndClose]);
  const handleSnooze = useCallback((item: AttentionItem, until: string) => hideAndClose({ item, mode: "snooze", until }), [hideAndClose]);
  const handleWithdraw = useCallback((item: AttentionItem, reason: string) => hideAndClose({ item, mode: "withdraw", reason }), [hideAndClose]);
  const handleTransfer = useCallback((item: AttentionItem, toUserId: string) => transfer({ item, userId: toUserId }), [transfer]);

  const mine = useMemo(() => {
    const folded = foldAttentionObligations(mineFeed?.items ?? NO_ITEMS);
    return { folded, ...splitWaitingCards(folded.cards) };
  }, [mineFeed]);
  const unassigned = useMemo(() => {
    const folded = foldAttentionObligations(unassignedFeed?.items ?? NO_ITEMS);
    return { folded, ...splitWaitingCards(folded.cards) };
  }, [unassignedFeed]);
  const mineCards = useMemo(() => mine.current.filter((item) => !hidden.has(item.id)), [mine, hidden]);
  const unassignedCards = useMemo(() => unassigned.current.filter((item) => !hidden.has(item.id)), [unassigned, hidden]);
  const waiting = useMemo(() => [...mineCards, ...unassignedCards], [mineCards, unassignedCards]);

  // `?card=` from a notification: that card opens and comes into view.
  const [searchParams] = useSearchParams();
  const cardParam = searchParams.get("card");
  const taskParam = parseTaskParam(searchParams.get("task"));
  const wanted = parseCardParam(cardParam);
  const wantedSourceKind = wanted?.sourceKind;
  const wantedSourceId = wanted?.sourceId;
  const wantedItem = wanted
    ? [...mine.folded.cards, ...unassigned.folded.cards]
      .find((item) => item.sourceKind === wantedSourceKind && item.subject.id === wantedSourceId)
    : undefined;
  const wantedItemId = wantedItem?.id ?? null;
  const feedsRead = mineFeed !== undefined && (unassignedFeed !== undefined || unassignedQuery.isError)
    && !mineQuery.isFetching && !unassignedQuery.isFetching;

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const [limit, setLimit] = useState(CARD_STEP);
  const [allUnassigned, setAllUnassigned] = useState(false);
  const openCard = useCallback((item: AttentionItem) => setExpandedId(item.id), []);
  // Your own cards come first, so wait for them before opening one.
  const firstInlineId = mineFeed ? mineCards.find((item) => isInlineResolvable(item) && !answersAtOnce(item))?.id ?? null : null;
  useEffect(() => {
    const target = cardParam ?? "first";
    if (openedFor === target) return;
    if (cardParam) {
      if (!wantedItemId) return;
      setExpandedId(wantedItemId);
    } else {
      if (!firstInlineId) return;
      setExpandedId(firstInlineId);
    }
    setOpenedFor(target);
  }, [cardParam, firstInlineId, openedFor, wantedItemId]);
  // Another card tapped while the page is open must be read, not answered from an old list.
  const { refetch: refetchMine } = mineQuery;
  const { refetch: refetchUnassigned } = unassignedQuery;
  useEffect(() => {
    if (!cardParam) return;
    void refetchMine();
    void refetchUnassigned();
  }, [cardParam, refetchMine, refetchUnassigned]);
  useEffect(() => {
    if (!cardParam || !wantedItemId || openedFor !== cardParam) return;
    const frame = requestAnimationFrame(() => {
      const row = document.getElementById(`attention-row-${wantedItemId}`);
      row?.scrollIntoView({ block: "start" });
      row?.querySelector<HTMLElement>("a, button")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [cardParam, openedFor, wantedItemId]);

  // Show at least up to the card someone came for.
  const wantedIndex = wantedItemId ? mineCards.findIndex((item) => item.id === wantedItemId) : -1;
  const shownMine = mineCards.slice(0, Math.max(limit, wantedIndex + 1));
  const wantedUnassigned = wantedItemId ? unassignedCards.findIndex((item) => item.id === wantedItemId) : -1;
  const shownUnassigned = allUnassigned ? unassignedCards : unassignedCards.slice(0, Math.max(UNASSIGNED_LIMIT, wantedUnassigned + 1));

  // The icon badge and any shown notices follow the list this page just read.
  const badge = mineFeed?.deskBadgeCount;
  useEffect(() => {
    if (badge !== undefined) void updateAppBadge(badge);
  }, [badge]);
  const companyPrefix = selectedCompany?.id === companyId ? selectedCompany.issuePrefix : null;
  const mineReadAt = mineQuery.dataUpdatedAt;
  const unassignedReadAt = unassignedQuery.dataUpdatedAt;
  useEffect(() => {
    if (!companyPrefix || !mineFeed || !unassignedFeed) return;
    void closeAnsweredNotifications({
      companyPrefix,
      waitingTags: new Set([...mineFeed.items, ...unassignedFeed.items].map((item) => cardNotificationTag(item.sourceKind, item.subject.id))),
      readAt: Math.min(mineReadAt, unassignedReadAt),
    });
  }, [companyPrefix, mineFeed, unassignedFeed, mineReadAt, unassignedReadAt]);

  const [subject, setSubject] = useState<AskSubject | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const askAbout = useCallback((item: AttentionItem) => {
    setSubject(askSubject(item));
    setFocusRequest((previous) => previous + 1);
  }, []);
  const clearSubject = useCallback(() => setSubject(null), []);

  const loading = mineView.kind === "loading" || mineView.kind === "reconnecting";
  usePageContentReady(!loading);

  const card = (item: AttentionItem, group: typeof mine) => (
    <ForYouCard
      key={item.id}
      item={item}
      companyId={companyId}
      open={expandedId === item.id}
      onOpen={openCard}
      onDismiss={handleDismiss}
      onSnooze={handleSnooze}
      onWithdraw={handleWithdraw}
      onTransfer={handleTransfer}
      closing={closingId === item.id}
      agentMap={agentMap}
      currentUserId={userId}
      userLabelMap={userLabelMap}
      userProfileMap={userProfileMap}
      evidence={attentionObligationEvidence(group.folded, item)}
      onAskAbout={askAbout}
    />
  );

  return (
    <div data-touch-cards className="mx-auto w-full max-w-3xl space-y-6 pb-8 md:space-y-8">
      {/* The bar above already says "For you" on a phone. */}
      <div className="hidden items-center justify-between gap-3 md:flex">
        <h1 className="text-2xl font-semibold text-foreground">For you</h1>
        <NotificationSettingsLink />
      </div>

      {connection !== "online" && mineFeed && (
        <p role="status" className="text-sm text-muted-foreground">
          This is what was here when you were last connected. It updates when the connection is back.
        </p>
      )}

      <NotificationsPrompt
        state={push.state}
        pending={push.turnOn.isPending}
        error={push.turnOn.error}
        onTurnOn={() => push.turnOn.mutate()}
      />

      <ForYouSection id="for-you-waiting" title="Waiting for you" count={mineCards.length}>
        {wanted && !wantedItem && feedsRead && (
          <p role="status" className="rounded-xl border border-border bg-muted px-4 py-3 text-sm text-foreground" data-card-gone>
            That request is no longer waiting. Someone answered it, or it was withdrawn.
            {taskParam && <> <Link to={`/issues/${taskParam}`} className="font-medium underline underline-offset-4">Open {taskParam}</Link></>}
          </p>
        )}
        {loading ? <ListSkeleton />
          : mineView.kind === "error" && mineView.errorKind === "auth" ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4">
              <p className="text-sm text-foreground">You were signed out.</p>
              <SignInAgainLink />
            </div>
          ) : mineView.kind === "error" && !mineFeed ? (
            <QueryErrorState error={mineView.error} size="panel" action="load what is waiting for you" onRetry={mineView.retry} retrying={mineView.isFetching} />
          ) : mineCards.length === 0 ? <ForYouNote>Nothing is waiting for you.</ForYouNote>
            : shownMine.map((item) => card(item, mine))}
        {mineCards.length > shownMine.length && (
          <Button type="button" variant="outline" className="min-h-11 w-full" onClick={() => setLimit(shownMine.length + CARD_STEP)}>
            Show more ({mineCards.length - shownMine.length})
          </Button>
        )}
        {unassignedCards.length > 0 && (
          <Button type="button" variant="ghost" className="min-h-11 text-muted-foreground" onClick={() => {
            const heading = document.getElementById("for-you-unassigned");
            heading?.focus({ preventScroll: true });
            heading?.scrollIntoView({ block: "start" });
          }}>
            {unassignedCards.length === 1 ? "1 request waits for anyone" : `${unassignedCards.length} requests wait for anyone`}
            <ArrowDown className="size-4" aria-hidden="true" />
          </Button>
        )}
        {mine.olderCount > 0 && (
          <Button asChild variant="ghost" size="sm" className="max-md:min-h-11">
            <Link to="/decisions">{mine.olderCount === 1 ? "1 older request" : `${mine.olderCount} older requests`}</Link>
          </Button>
        )}
      </ForYouSection>

      <AskAgent
        companyId={companyId}
        userId={userId}
        agents={agents}
        subject={subject}
        focusRequest={focusRequest}
        onClearSubject={clearSubject}
      />

      <HappeningNow companyId={companyId} currentUserId={userId} />
      {unassignedCards.length > 0 && (
        <ForYouSection id="for-you-unassigned" title="Waiting for anyone" count={unassignedCards.length}>
          <p className="text-sm text-muted-foreground">Nobody is named on these. You can answer them too.</p>
          {shownUnassigned.map((item) => card(item, unassigned))}
          {unassignedCards.length > shownUnassigned.length && (
            <Button type="button" variant="outline" className="min-h-11 w-full" onClick={() => setAllUnassigned(true)}>
              Show all ({unassignedCards.length})
            </Button>
          )}
        </ForYouSection>
      )}

      <StuckTasks companyId={companyId} currentUserId={userId} waiting={waiting} agentMap={agentMap} userLabelMap={userLabelMap} />
      <FinishedRecently companyId={companyId} />
      <div className="md:hidden"><NotificationSettingsLink /></div>
    </div>
  );
}
