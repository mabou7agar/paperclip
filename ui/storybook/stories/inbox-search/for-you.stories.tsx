import type { ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { AttentionItem } from "@paperclipai/shared";
import { AttentionQueueRow } from "@/components/AttentionQueueRow";
import { SignInAgainMessage } from "@/components/ConnectionStatusBanner";
import { ForYouNote, ForYouSection } from "@/components/for-you/ForYouSection";
import { ForYouList, ForYouTaskRow } from "@/components/for-you/ForYouTaskRow";
import { NotificationsPrompt } from "@/components/for-you/NotificationsPrompt";
import { StatusGlyph } from "@/components/StatusGlyph";
import { waitingGuidance } from "@/lib/for-you";

const companyId = "company-storybook";
const at = "2026-10-30T11:00:00Z";
const noop = () => {};

const approval = {
  id: "approval-1", companyId, sourceKind: "approval",
  subject: { kind: "approval", id: "approval-1", companyId, title: "Publish the new price list", identifier: null, status: "pending", href: "/PAP/approvals/approval-1", metadata: {} },
  whyNow: "Nora asks before publishing.",
  decisionVerbs: [{ id: "approve", label: "Approve", description: null }, { id: "reject", label: "Reject", description: null }],
  inlineResolvable: true, entryRule: "", exitRule: "", dedupKey: "approval-1", dismissalKey: "attention:approval-1", dismissal: null,
  severity: "medium", rank: 0, activityAt: at, createdAt: at, updatedAt: at,
  relatedIssue: { kind: "issue", id: "issue-12", companyId, title: "Update prices", identifier: "PAP-12", status: "in_review", href: "/PAP/issues/PAP-12", metadata: {} },
  audience: { kind: "user", userId: "user-scott", reason: "addressed", transferredByUserId: null },
  stale: null, required: true, changeFingerprint: "fixture", closeModes: ["archive", "snooze"], obligationKey: null, obligationLeadId: null,
  project: null, workspace: null, expiresAt: null, ruleKey: null, originAgentName: "Nora", queues: [], shelf: false,
  retentionDays: 30, keep: false, archivedAt: null, retentionVersion: 1, decideBy: null, decideByAttribution: null, detail: null,
} as unknown as AttentionItem;

function Screen({ children }: { children: ReactNode }) {
  return <div className="mx-auto max-w-3xl space-y-8 bg-background p-4">{children}</div>;
}

const meta: Meta<typeof NotificationsPrompt> = {
  id: "pages-for-you",
  title: "Tasks and conversations/Inbox, decisions, and search/Pages/For you",
  component: NotificationsPrompt,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: ["inbox-search/decisions"],
      implementation: "production",
      boundary: "fixtures",
      notes: "Shipped parts of the For you phone screen with fixture data. Reading the lists, answering, asking an agent and push delivery need the running app.",
    },
  },
};
export default meta;

type Story = StoryObj<typeof NotificationsPrompt>;

export const Parts: Story = {
  render: () => (
    <Screen>
      <ForYouSection id="waiting" title="Waiting for you" count={1}>
        <AttentionQueueRow
          item={approval} companyId={companyId} expanded={false} onToggleExpand={noop} onDismiss={noop}
          currentUserId="user-scott" guidance={waitingGuidance(approval)} onAskAbout={noop}
        />
      </ForYouSection>
      <ForYouSection id="stuck" title="Stuck">
        <ForYouList>
          <ForYouTaskRow to="/issues/PAP-9" leading={<StatusGlyph status="blocked" size="md" />} title="Send the October invoices"
            detail={<>PAP-9 · Waits for a task nobody has taken. <span className="text-foreground">Who must act: Nobody yet</span></>} />
        </ForYouList>
      </ForYouSection>
      <ForYouSection id="empty" title="Nothing waiting"><ForYouNote>Nothing is waiting for you.</ForYouNote></ForYouSection>
    </Screen>
  ),
};

export const NotificationStates: Story = {
  render: () => (
    <Screen>
      {(["off", "install_first", "blocked", "server_off"] as const).map((state) => (
        <NotificationsPrompt key={state} state={state} pending={false} error={null} onTurnOn={noop} />
      ))}
      <NotificationsPrompt state="off" pending={false} error={new Error("The server did not answer.")} onTurnOn={noop} />
    </Screen>
  ),
};

export const SignedOut: Story = { render: () => <SignInAgainMessage pendingWrites={1} /> };
