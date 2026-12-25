import { Bell, BellOff, Share } from "lucide-react";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { PushDeviceState } from "@/hooks/usePushNotifications";
import { NotificationsBlockedError } from "@/lib/push-notifications";
import { Link } from "@/lib/router";

/** Plain words for every state in which this device cannot be, or is not yet, notified. */
export const NOTIFICATION_STATE_TEXT: Record<Exclude<PushDeviceState, "loading" | "on">, { title: string; body: string }> = {
  off: {
    title: "Get told when something waits for you",
    body: "Your phone or computer shows a notice when an agent needs your answer. Nothing else.",
  },
  install_first: {
    title: "To get notices on this iPhone or iPad",
    body: "In Safari, tap Share, then “Add to Home Screen”. Open Paperclip from the new icon and turn notifications on there. It needs iOS 16.4 or later.",
  },
  blocked: {
    title: "Notifications are blocked",
    body: "Your device blocks them for Paperclip. Allow notifications for Paperclip in your device or browser settings, then open this page again.",
  },
  server_off: {
    title: "Notifications are not set up",
    body: "Whoever runs this Paperclip has to add the notification keys first.",
  },
  unsupported: {
    title: "This browser cannot show notifications",
    body: "Open Paperclip in a current version of Chrome, Edge, Firefox or Safari.",
  },
  unknown: {
    title: "Could not check notifications",
    body: "Reload the page to try again.",
  },
};

export function turnOnErrorText(error: unknown): string | null {
  // The blocked state already explains itself.
  if (!error || error instanceof NotificationsBlockedError) return null;
  return `Could not turn notifications on. ${error instanceof DOMException ? "Your browser refused. Try again." : describeError(error).body}`;
}

/** The offer on the For you screen. It only asks for permission after a tap. */
export function NotificationsPrompt({ state, pending, error, onTurnOn }: {
  state: PushDeviceState;
  pending: boolean;
  error: unknown;
  onTurnOn: () => void;
}) {
  if (state === "loading" || state === "on" || state === "unknown" || state === "unsupported") return null;
  const { title, body } = NOTIFICATION_STATE_TEXT[state];
  const errorText = turnOnErrorText(error);
  const Icon = state === "install_first" ? Share : state === "off" ? Bell : BellOff;
  return (
    <Card className="flex-row flex-wrap items-start gap-3 rounded-xl p-4" data-notifications-prompt={state}>
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="text-sm text-muted-foreground">{body}</p>
        {errorText && <p role="alert" className="text-sm text-destructive">{errorText}</p>}
      </div>
      {state === "off" && (
        <div className="flex w-full flex-wrap items-center gap-2 pl-7">
          <Button type="button" className="min-h-11" disabled={pending} onClick={onTurnOn}>
            {pending ? "Turning on…" : "Turn on notifications"}
          </Button>
        </div>
      )}
    </Card>
  );
}

export function NotificationSettingsLink() {
  return (
    <Button asChild variant="ghost" size="sm" className="max-md:min-h-11">
      <Link to="/company/settings/instance/profile#notifications">Notifications</Link>
    </Button>
  );
}
