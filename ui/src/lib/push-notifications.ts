import type { CreateWebPushDevice } from "@paperclipai/shared";
import { DEVICE_STORAGE_KEYS } from "./device-storage";
import { isChromelessDisplayMode } from "./pwa-display-mode";

/** What this browser can do about notifications, before asking the server. */
export type PushSupport =
  | "available"
  /** iPhone or iPad in a browser tab: iOS only allows notifications for an app on the Home Screen. */
  | "install_first"
  | "unsupported";

interface PushEnvironment {
  userAgent: string;
  maxTouchPoints: number;
  installed: boolean;
  hasPush: boolean;
}

function readEnvironment(): PushEnvironment {
  return {
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    installed: isChromelessDisplayMode(),
    hasPush: window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window,
  };
}

/** iPadOS presents itself as a Mac, but no Mac has a touch screen. */
function isAppleMobile({ userAgent, maxTouchPoints }: Pick<PushEnvironment, "userAgent" | "maxTouchPoints">): boolean {
  return /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}

export function pushSupport(environment: PushEnvironment = readEnvironment()): PushSupport {
  if (isAppleMobile(environment) && !environment.installed) return "install_first";
  return environment.hasPush ? "available" : "unsupported";
}

/** A name the person recognizes in their device list. */
export function deviceLabel(environment: Pick<PushEnvironment, "userAgent" | "maxTouchPoints" | "installed"> = readEnvironment()): string {
  const { userAgent, installed } = environment;
  const device = /iPhone/.test(userAgent) ? "iPhone"
    : isAppleMobile(environment) ? "iPad"
      : /Android/.test(userAgent) ? (/Mobile/.test(userAgent) ? "Android phone" : "Android tablet")
        : /Macintosh/.test(userAgent) ? "Mac"
          : /Windows/.test(userAgent) ? "Windows computer"
            : /CrOS/.test(userAgent) ? "Chromebook"
              : /Linux/.test(userAgent) ? "Linux computer" : "Device";
  if (installed) return `${device}, Paperclip app`;
  const browser = /Edg\//.test(userAgent) ? "Edge"
    : /Firefox\//.test(userAgent) ? "Firefox"
      : /Chrome\//.test(userAgent) ? "Chrome"
        : /Safari\//.test(userAgent) ? "Safari" : null;
  return browser ? `${device}, ${browser}` : device;
}

/** How the server names a device without repeating its address. */
export async function endpointFingerprint(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function keyBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), (char) => char.charCodeAt(0));
}

function sameKey(current: ArrayBuffer | null, expected: Uint8Array): boolean {
  if (!current || current.byteLength !== expected.byteLength) return false;
  return new Uint8Array(current).every((byte, index) => byte === expected[index]);
}

async function currentRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  return (await navigator.serviceWorker.getRegistration()) ?? null;
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  return (await (await currentRegistration())?.pushManager?.getSubscription()) ?? null;
}

export class NotificationsBlockedError extends Error {
  constructor() {
    super("Notifications are blocked for this site.");
    this.name = "NotificationsBlockedError";
  }
}

/** Asks for permission and subscribes. Call it only from a tap: browsers refuse, or punish, anything else. */
export async function subscribeThisDevice(publicKey: string): Promise<CreateWebPushDevice> {
  if (await Notification.requestPermission() !== "granted") throw new NotificationsBlockedError();
  const { pushManager } = await navigator.serviceWorker.ready;
  const applicationServerKey = keyBytes(publicKey);
  let subscription = await pushManager.getSubscription();
  // The server's keys changed: the old subscription can never deliver again.
  if (subscription && !sameKey(subscription.options.applicationServerKey, applicationServerKey)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys.auth) throw new Error("This browser did not return a usable subscription.");
  return { subscription: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }, deviceLabel: deviceLabel() };
}

export function rememberNotificationsOwner(userId: string): void {
  try { localStorage.setItem(DEVICE_STORAGE_KEYS.notificationsOwner, userId); } catch { /* Storage unavailable. */ }
}

/**
 * Stop this browser receiving anyone's notifications and take shown ones away.
 * It needs no server: the push service rejects the address from then on, and
 * the server forgets the device at its next send.
 */
export async function stopNotificationsOnThisDevice(): Promise<void> {
  try { localStorage.removeItem(DEVICE_STORAGE_KEYS.notificationsOwner); } catch { /* Storage unavailable. */ }
  try {
    const registration = await currentRegistration();
    if (!registration) return;
    await (await registration.pushManager?.getSubscription())?.unsubscribe();
    for (const notification of await registration.getNotifications()) notification.close();
    await updateAppBadge(0);
  } catch { /* No push here, or the browser refused. */ }
}

/** A different account signed in here: the previous person's cards must not keep arriving. */
export async function stopNotificationsOfOtherAccount(userId: string): Promise<void> {
  let owner: string | null = null;
  try { owner = localStorage.getItem(DEVICE_STORAGE_KEYS.notificationsOwner); } catch { return; }
  if (owner && owner !== userId) await stopNotificationsOnThisDevice();
}

export async function updateAppBadge(count: number): Promise<void> {
  const badge = navigator as Navigator & { setAppBadge?: (count: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  try {
    if (count > 0) await badge.setAppBadge?.(count);
    else await badge.clearAppBadge?.();
  } catch { /* Not installed, or not allowed. */ }
}

const CARD_TAG_PREFIX = "card:";

/** The tag the server gives a card's notification (server/src/services/web-push/cards.ts). */
export function cardNotificationTag(sourceKind: string, sourceId: string): string {
  return `${CARD_TAG_PREFIX}${sourceKind}:${sourceId}`;
}

/** A list this old may already miss a card whose notification just arrived. */
const JUST_ARRIVED_MS = 30_000;

/**
 * Take away one company's notifications whose cards no longer wait.
 * `waitingTags` is every card the person can see waiting, as read at `readAt`.
 */
export async function closeAnsweredNotifications(input: {
  companyPrefix: string;
  waitingTags: ReadonlySet<string>;
  readAt: number;
}): Promise<void> {
  try {
    for (const notification of await (await currentRegistration())?.getNotifications() ?? []) {
      const data = notification.data as { path?: unknown; receivedAt?: unknown } | null;
      if (!notification.tag.startsWith(CARD_TAG_PREFIX) || input.waitingTags.has(notification.tag)) continue;
      if (typeof data?.path !== "string" || !data.path.startsWith(`/${input.companyPrefix}/`)) continue;
      if (typeof data.receivedAt === "number" && data.receivedAt > input.readAt - JUST_ARRIVED_MS) continue;
      notification.close();
    }
  } catch { /* Not supported here. */ }
}
