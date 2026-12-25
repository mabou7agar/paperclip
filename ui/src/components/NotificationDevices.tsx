import { useEffect } from "react";
import { Bell, LoaderCircle, Smartphone } from "lucide-react";
import type { WebPushDevice, WebPushTestResult } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { NOTIFICATION_STATE_TEXT, turnOnErrorText } from "@/components/for-you/NotificationsPrompt";
import { QueryErrorState } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { usePushNotifications } from "@/hooks/usePushNotifications";
import { timeAgo } from "@/lib/timeAgo";

const TEST_FAILURE_TEXT: Record<Extract<WebPushTestResult, { delivered: false }>["reason"], string> = {
  device_gone: "That device no longer accepts notifications, so it was removed. Turn them on again there.",
  push_service_unavailable: "The notification service did not answer. Try again in a minute.",
  push_service_rejected: "The notification service refused the message. Check the notification keys on the server.",
};

function lastNotice(device: WebPushDevice): string {
  const failed = device.lastFailureAt && (!device.lastSuccessAt || device.lastFailureAt > device.lastSuccessAt);
  if (failed) return `Last notification failed ${timeAgo(device.lastFailureAt!)}`;
  if (device.lastSuccessAt) return `Last notification ${timeAgo(device.lastSuccessAt)}`;
  return `Added ${timeAgo(device.createdAt)}. No notifications yet`;
}

/** Profile settings: the person's own devices, with a test and a way to remove each. */
export function NotificationDevices({ companyId }: { companyId: string | null }) {
  const push = usePushNotifications(companyId);
  const { state, devices, thisDevice, status, turnOn, remove, test } = push;

  // The page opens before its data, so the browser cannot scroll here by itself.
  useEffect(() => {
    if (window.location.hash === "#notifications") document.getElementById("notifications")?.scrollIntoView();
  }, []);

  const explanation = state === "loading" || state === "on" ? null : NOTIFICATION_STATE_TEXT[state];
  const turnOnError = turnOnErrorText(turnOn.error);
  const testError = test.isError ? describeError(test.error).body
    : test.data?.delivered === false ? TEST_FAILURE_TEXT[test.data.reason] : null;

  return (
    <section id="notifications" aria-labelledby="notifications-title" className="min-w-0 scroll-mt-4 space-y-4">
      <div className="space-y-1">
        <h2 id="notifications-title" className="flex items-center gap-2 text-sm font-medium text-foreground">
          <Bell className="size-4 text-muted-foreground" aria-hidden="true" />
          Notifications
        </h2>
        <p className="text-sm text-muted-foreground">Your devices show a notice when something waits for your answer.</p>
      </div>

      {state === "unknown" ? (
        <QueryErrorState error={status.error} size="panel" action="load your devices" onRetry={() => void status.refetch()} retrying={status.isFetching} />
      ) : explanation && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-4" data-notifications-state={state}>
          <div className="min-w-0 flex-1 basis-60 space-y-1">
            <p className="text-sm font-medium text-foreground">{state === "off" ? "Notifications are off on this device" : explanation.title}</p>
            {state !== "off" && <p className="text-sm text-muted-foreground">{explanation.body}</p>}
            {turnOnError && <p role="alert" className="text-sm text-destructive">{turnOnError}</p>}
          </div>
          {state === "off" && (
            <Button type="button" className="max-md:min-h-11" disabled={!companyId || turnOn.isPending} onClick={() => turnOn.mutate()}>
              {turnOn.isPending ? "Turning on…" : "Turn on notifications"}
            </Button>
          )}
        </div>
      )}

      {devices.length > 0 && (
        <ul className="divide-y divide-border rounded-lg border border-border" aria-label="Your devices">
          {devices.map((device) => {
            const testing = test.isPending && test.variables?.id === device.id;
            const removing = remove.isPending && remove.variables?.id === device.id;
            return (
              <li key={device.id} className="flex flex-wrap items-center gap-3 p-4">
                <Smartphone className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <div className="min-w-0 flex-1 basis-40">
                  <p className="text-sm text-foreground wrap-anywhere">
                    {device.deviceLabel}
                    {device.id === thisDevice?.id && <span className="text-muted-foreground"> (this device)</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">{lastNotice(device)}</p>
                </div>
                <div className="flex items-center gap-2">
                  <Button type="button" variant="outline" size="sm" className="max-md:min-h-11" aria-label={`Send a test to ${device.deviceLabel}`}
                    disabled={!companyId || test.isPending || status.data?.enabled !== true} onClick={() => test.mutate(device)}>
                    {testing && <LoaderCircle className="size-4 motion-safe:animate-spin" />}
                    Send a test
                  </Button>
                  <Button type="button" variant="ghost" size="sm" className="max-md:min-h-11" aria-label={`Remove ${device.deviceLabel}`}
                    disabled={!companyId || remove.isPending} onClick={() => remove.mutate(device)}>
                    {removing && <LoaderCircle className="size-4 motion-safe:animate-spin" />}
                    Remove
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div aria-live="polite" className="text-sm">
        {test.data?.delivered && <p className="text-foreground">Test sent to {test.variables?.deviceLabel}. It should appear in a few seconds.</p>}
        {testError && <p className="text-destructive">{testError}</p>}
        {remove.isError && <p className="text-destructive">Could not remove the device. {describeError(remove.error).body}</p>}
      </div>
    </section>
  );
}
