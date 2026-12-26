import { Agent } from "node:https";
import { isAllowedWebPushEndpoint } from "@paperclipai/shared";
import type { WebPushConfig } from "./config.js";

export type WebPushTarget = { endpoint: string; p256dhKey: string; authKey: string };

export type WebPushOutcome =
  | { kind: "sent" }
  /** The push service no longer knows this device. */
  | { kind: "gone" }
  | { kind: "retry"; code: string; retryAfterMs: number | null }
  | { kind: "rejected"; code: string };

export type WebPushMessage = { payload: string; topic?: string; ttlSeconds: number };
export type WebPushSend = (config: WebPushConfig, target: WebPushTarget, message: WebPushMessage) => Promise<WebPushOutcome>;

export const WEB_PUSH_TIMEOUT_MS = 10_000;

function retryAfterMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Maps a push service answer to what to do next. Any 3xx is a rejection: redirects are never followed. */
export function webPushOutcomeForStatus(status: number, retryAfter: unknown): WebPushOutcome {
  if (status >= 200 && status < 300) return { kind: "sent" };
  if (status === 404 || status === 410) return { kind: "gone" };
  if (status === 408 || status === 429 || status >= 500) {
    return { kind: "retry", code: `http_${status}`, retryAfterMs: retryAfterMs(retryAfter) };
  }
  return { kind: "rejected", code: `http_${status}` };
}

/**
 * Sends one encrypted message. Results carry fixed codes only: errors from the
 * library include the device address, so they never leave this function.
 */
export function createWebPushTransport(options: { agent?: () => Agent; timeoutMs?: number } = {}): WebPushSend {
  const timeoutMs = options.timeoutMs ?? WEB_PUSH_TIMEOUT_MS;
  return async (config, target, message) => {
    if (!isAllowedWebPushEndpoint(target.endpoint)) return { kind: "rejected", code: "endpoint_not_allowed" };
    const { sendNotification } = await import("web-push");
    // One agent per send, so the overall deadline can close its socket.
    const agent = options.agent?.() ?? new Agent({ keepAlive: false });
    let deadline: NodeJS.Timeout | undefined;
    try {
      const sending = sendNotification(
        { endpoint: target.endpoint, keys: { p256dh: target.p256dhKey, auth: target.authKey } },
        message.payload,
        {
          vapidDetails: config,
          TTL: message.ttlSeconds,
          urgency: "high",
          ...(message.topic ? { topic: message.topic } : {}),
          timeout: timeoutMs,
          agent,
        },
      );
      const expired = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("deadline")), timeoutMs);
      });
      sending.catch(() => undefined);
      await Promise.race([sending, expired]);
      return { kind: "sent" };
    } catch (error) {
      const status = (error as { statusCode?: unknown } | null)?.statusCode;
      if (typeof status !== "number") return { kind: "retry", code: "unreachable", retryAfterMs: null };
      const headers = (error as { headers?: Record<string, unknown> }).headers;
      return webPushOutcomeForStatus(status, headers?.["retry-after"]);
    } finally {
      clearTimeout(deadline);
      agent.destroy();
    }
  };
}
