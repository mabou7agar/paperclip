import { z } from "zod";

export const WEB_PUSH_DEVICE_LABEL_MAX_LENGTH = 80;
export const WEB_PUSH_MAX_DEVICES_PER_USER = 20;

/** The push services the supported browsers use. Nothing else may be contacted. */
const PUSH_SERVICE_HOSTS: ReadonlySet<string> = new Set([
  "fcm.googleapis.com",
  "web.push.apple.com",
  "updates.push.services.mozilla.com",
]);
const WINDOWS_PUSH_SERVICE_SUFFIX = ".notify.windows.com";

/**
 * A browser supplies this URL and the server posts to it, so only https on the
 * default port of a known push service is accepted. Checked when a device
 * registers and again before every send.
 */
export function isAllowedWebPushEndpoint(value: string): boolean {
  if (value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "" || url.hash !== "") return false;
  return PUSH_SERVICE_HOSTS.has(url.hostname)
    || (url.hostname.endsWith(WINDOWS_PUSH_SERVICE_SUFFIX) && url.hostname.length > WINDOWS_PUSH_SERVICE_SUFFIX.length);
}

const base64Url = (length: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${length}}={0,2}$`), "Invalid key");

export const webPushSubscriptionSchema = z.object({
  endpoint: z.string().max(2048).refine(isAllowedWebPushEndpoint, { message: "Unsupported push service" }),
  keys: z.object({ p256dh: base64Url(87), auth: base64Url(22) }).strict(),
}).strict();

export const createWebPushDeviceSchema = z.object({
  subscription: webPushSubscriptionSchema,
  deviceLabel: z.string().trim().min(1).max(WEB_PUSH_DEVICE_LABEL_MAX_LENGTH),
}).strict();
export type CreateWebPushDevice = z.infer<typeof createWebPushDeviceSchema>;

/** Sent by the service worker when the browser replaces a subscription. */
export const renewWebPushDeviceSchema = z.object({
  previousEndpoint: z.string().max(2048),
  subscription: webPushSubscriptionSchema,
}).strict();
export type RenewWebPushDevice = z.infer<typeof renewWebPushDeviceSchema>;

export interface WebPushDevice {
  id: string;
  deviceLabel: string;
  /** SHA-256 of the device address, so a browser can recognize itself in the list. */
  fingerprint: string;
  createdAt: string;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
}

export interface WebPushStatus {
  /** False when the server has no push keys. */
  enabled: boolean;
  publicKey: string | null;
  devices: WebPushDevice[];
}

export type WebPushTestResult =
  | { delivered: true }
  | { delivered: false; reason: "device_gone" | "push_service_unavailable" | "push_service_rejected" };
