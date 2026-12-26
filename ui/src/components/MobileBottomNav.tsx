import { uiStyle } from "@/lib/ui-refresh";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { useMemo } from "react";
import { useCoordinatorAttentionCount } from "@/hooks/useCoordinatorAttentionCount";
import { NavLink, useLocation } from "@/lib/router";
import {
  Bell,
  House,
  CircleCheck,
  SquarePen,
  Users,
  MessageCircle,
  Inbox,
} from "lucide-react";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { SIDEBAR_SCROLL_RESET_STATE } from "../lib/navigation-scroll";
import { cn } from "../lib/utils";
import { useInboxBadge } from "../hooks/useInboxBadge";
import { useAgentChatEnabled } from "@/hooks/useAgentChatEnabled";
import { useCombinedInboxTasksEnabled } from "@/hooks/useCombinedInboxTasksEnabled";
import { useCachedUnreadChatCount } from "@/hooks/useCachedUnreadChatCount";
import { FOR_YOU_PATH } from "@/lib/for-you";
import { useCompanyHomePath } from "@/hooks/useCompanyHomePath";
import { useResponsibilitiesEnabled } from "@/hooks/useResponsibilitiesEnabled";
import { Badge } from "@/components/ui/badge";

interface MobileBottomNavProps {
  visible: boolean;
}

interface MobileNavLinkItem {
  type: "link";
  to: string;
  label: string;
  icon: typeof House;
  badge?: number;
  ariaLabel?: string;
}

interface MobileNavActionItem {
  type: "action";
  label: string;
  icon: typeof SquarePen;
  onClick: () => void;
}

type MobileNavItem = MobileNavLinkItem | MobileNavActionItem;

function chatTab(unread: number): MobileNavLinkItem {
  return {
    type: "link", to: "/chats", label: "Chat", icon: MessageCircle, badge: unread,
    ariaLabel: unread > 0 ? `Chat, ${unread} unread conversation${unread === 1 ? "" : "s"}` : undefined,
  };
}

function forYouTab(waiting: number): MobileNavLinkItem {
  return {
    type: "link", to: FOR_YOU_PATH, label: "For you", icon: Bell, badge: waiting,
    ariaLabel: waiting > 0 ? `For you, ${waiting} waiting` : undefined,
  };
}

export function MobileBottomNav({ visible }: MobileBottomNavProps) {
  const location = useLocation();
  const { selectedCompanyId } = useCompany();
  const { openNewIssue } = useDialogActions();
  const { enabled: agentChatEnabled } = useAgentChatEnabled();
  const { enabled: coordinatorWorkspaceEnabled } = useCoordinatorWorkspaceEnabled();
  const unreadChats = useCachedUnreadChatCount(selectedCompanyId);
  const inboxBadge = useInboxBadge(coordinatorWorkspaceEnabled ? null : selectedCompanyId);
  const { enabled: combinedInboxTasksEnabled } = useCombinedInboxTasksEnabled();
  const attentionCount = useCoordinatorAttentionCount(selectedCompanyId);
  const { path: homePath } = useCompanyHomePath();
  const { enabled: responsibilitiesHome } = useResponsibilitiesEnabled();

  // Five tabs at most. For you leads in every mix, with the waiting count. The
  // last slot goes to the page a mix cannot do without: Home while
  // Responsibilities is home, else Inbox, else Agents when Inbox lives inside
  // Tasks (whose badge it then carries). Everything else is in the menu.
  const items = useMemo<MobileNavItem[]>(() => {
    const tasksHoldInbox = combinedInboxTasksEnabled && !coordinatorWorkspaceEnabled;
    const home: MobileNavItem = { type: "link", to: homePath, label: "Home", icon: House };
    const agents: MobileNavItem = { type: "link", to: "/agents/all", label: "Agents", icon: Users };
    // No count: For you already counts what needs an answer. Inbox marks its own unread tasks.
    const inbox: MobileNavItem = coordinatorWorkspaceEnabled
      ? { type: "link", to: "/decisions", label: "Inbox", icon: Inbox }
      : { type: "link", to: "/inbox", label: "Inbox", icon: Inbox };
    return [
      forYouTab(attentionCount),
      coordinatorWorkspaceEnabled || agentChatEnabled ? chatTab(unreadChats) : agents,
      { type: "action", label: "New Task", icon: SquarePen, onClick: () => openNewIssue() },
      { type: "link", to: "/issues", label: "Tasks", icon: CircleCheck, badge: tasksHoldInbox ? inboxBadge.inbox : undefined },
      responsibilitiesHome ? home : tasksHoldInbox ? agents : inbox,
    ];
  },
    [unreadChats, openNewIssue, inboxBadge.inbox, agentChatEnabled, combinedInboxTasksEnabled, coordinatorWorkspaceEnabled, attentionCount, homePath, responsibilitiesHome],
  );

  return (
    <nav
      className={cn(
        `mobile-bottom-nav fixed bottom-0 left-0 right-0 z-30 ${uiStyle("bg-muted", "border-t border-sidebar-border bg-sidebar")} md:hidden pb-(--sz-safe-bottom)`,
      )}
      data-visible={visible}
      inert={!visible}
      aria-label="Mobile navigation"
    >
      <div
        className="grid h-16 px-1"
        style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
      >
        {items.map((item) => {
          if (item.type === "action") {
            const Icon = item.icon;
            const active = /\/issues\/new(?:\/|$)/.test(location.pathname);
            return (
              <button
                key={item.label}
                type="button"
                onClick={item.onClick}
                className={cn(
                  "relative flex min-w-0 flex-col items-center justify-center gap-1 rounded-md text-(length:--text-nano) font-medium transition-colors",
                  active
                    ? uiStyle("text-foreground", "text-info")
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className={uiStyle("h-(--sz-18px) w-(--sz-18px)", "size-5")} />
                <span className="truncate">{item.label}</span>
              </button>
            );
          }

          const Icon = item.icon;
          return (
            <NavLink
              key={item.label}
              to={item.to}
              aria-label={item.ariaLabel}
              state={SIDEBAR_SCROLL_RESET_STATE}
              className={({ isActive }) =>
                cn(
                  "relative flex min-w-0 flex-col items-center justify-center gap-1 rounded-md text-(length:--text-nano) font-medium transition-colors",
                  isActive
                    ? uiStyle("text-foreground", "text-info")
                    : "text-muted-foreground hover:text-foreground",
                )
              }
            >
              {({ isActive }) => (
                <>
                  <span className="relative inline-flex items-center justify-center">
                    <Icon className={cn(uiStyle("h-(--sz-18px) w-(--sz-18px)", "size-5"), isActive && "stroke-(length:--sw-2_3)")} />
                    {item.badge != null && item.badge > 0 && (
                      <Badge
                        variant="ghost"
                        data-slot="mobile-nav-badge"
                        className={`pointer-events-none absolute -top-1.5 ${uiStyle("left-3 min-w-4 bg-primary px-1 py-0.5 text-(length:--text-nano) leading-none tabular-nums text-primary-foreground", "left-full count-unread count-compact")}`}
                      >
                        {item.badge > 99 ? "99+" : item.badge}
                      </Badge>
                    )}
                  </span>
                  <span className="truncate">{item.label}</span>
                </>
              )}
            </NavLink>
          );
        })}
      </div>
    </nav>
  );
}
