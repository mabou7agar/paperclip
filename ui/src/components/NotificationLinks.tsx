import { useEffect } from "react";
import { useNavigate } from "@/lib/router";

/** Sent by `public/sw.js` when a notification is tapped while the app is open. */
export const OPEN_NOTIFICATION_MESSAGE = "paperclip:open-notification";

/**
 * Opens a tapped notification inside the running app, so nothing typed
 * elsewhere is lost to a page load. The reply tells the worker it is handled.
 */
export function NotificationLinks() {
  const navigate = useNavigate();
  useEffect(() => {
    const container = typeof navigator === "undefined" ? undefined : navigator.serviceWorker;
    if (!container) return;
    const onMessage = (event: MessageEvent) => {
      const message = event.data as { type?: unknown; path?: unknown } | null;
      if (message?.type !== OPEN_NOTIFICATION_MESSAGE || typeof message.path !== "string") return;
      if (new URL(message.path, window.location.origin).origin !== window.location.origin) return;
      event.ports[0]?.postMessage("opened");
      navigate(message.path);
    };
    container.addEventListener("message", onMessage);
    // Messages queue until a page that listens with addEventListener asks for them.
    container.startMessages();
    return () => container.removeEventListener("message", onMessage);
  }, [navigate]);
  return null;
}
