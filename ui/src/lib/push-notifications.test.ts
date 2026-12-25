// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceState } from "@/hooks/usePushNotifications";
import { clearBrowserDataForSignOut, reconcileBrowserDataOwner } from "./account-browser-data";
import {
  closeAnsweredNotifications,
  deviceLabel,
  endpointFingerprint,
  NotificationsBlockedError,
  pushSupport,
  rememberNotificationsOwner,
  subscribeThisDevice,
} from "./push-notifications";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const MAC_CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";

const unsubscribe = vi.fn(async () => true);
let subscription: any;
const pushManager = { getSubscription: vi.fn(async () => subscription), subscribe: vi.fn() };
let notifications: Array<{ tag: string; data: unknown; close: ReturnType<typeof vi.fn> }>;
const registration = { pushManager, getNotifications: async () => notifications };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
  notifications = [];
  subscription = null;
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { ready: Promise.resolve(registration), getRegistration: async () => registration, addEventListener: () => {} },
  });
});
afterEach(() => vi.unstubAllGlobals());

const saved = (key: string) => ({
  endpoint: "https://fcm.googleapis.com/x",
  options: { applicationServerKey: new Uint8Array([...atob(key)].map((char) => char.charCodeAt(0))).buffer },
  toJSON: () => ({ endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "p", auth: "a" } }),
  unsubscribe,
});

describe("push support", () => {
  const base = { maxTouchPoints: 0, installed: false, hasPush: true };
  it("sends an iPhone or iPad browser to the Home Screen first", () => {
    expect(pushSupport({ ...base, userAgent: IPHONE, maxTouchPoints: 5, hasPush: false })).toBe("install_first");
    expect(pushSupport({ ...base, userAgent: MAC_CHROME, maxTouchPoints: 5 })).toBe("install_first");
    expect(pushSupport({ ...base, userAgent: IPHONE, maxTouchPoints: 5, installed: true })).toBe("available");
    expect(pushSupport({ ...base, userAgent: IPHONE, maxTouchPoints: 5, installed: true, hasPush: false })).toBe("unsupported");
    expect(pushSupport({ ...base, userAgent: MAC_CHROME })).toBe("available");
  });
  it("names devices the way people do", () => {
    expect(deviceLabel({ userAgent: IPHONE, maxTouchPoints: 5, installed: true })).toBe("iPhone, Paperclip app");
    expect(deviceLabel({ userAgent: ANDROID, maxTouchPoints: 5, installed: false })).toBe("Android phone, Chrome");
    expect(deviceLabel({ userAgent: MAC_CHROME, maxTouchPoints: 0, installed: false })).toBe("Mac, Chrome");
  });
  it("matches the server's fingerprint", async () => {
    vi.stubGlobal("crypto", (await import("node:crypto")).webcrypto);
    expect(await endpointFingerprint("https://fcm.googleapis.com/x"))
      .toBe(createHash("sha256").update("https://fcm.googleapis.com/x").digest("hex"));
  });
  it("picks one state, most basic obstacle first", () => {
    const ready = { loaded: true, failed: false, enabled: true, support: "available", blocked: false, registered: false } as const;
    expect(deviceState({ ...ready, loaded: false })).toBe("loading");
    expect(deviceState({ ...ready, loaded: false, failed: true })).toBe("unknown");
    expect(deviceState({ ...ready, enabled: false, support: "install_first" })).toBe("server_off");
    expect(deviceState({ ...ready, support: "install_first", blocked: true })).toBe("install_first");
    expect(deviceState({ ...ready, blocked: true, registered: true })).toBe("blocked");
    expect(deviceState(ready)).toBe("off");
    expect(deviceState({ ...ready, registered: true })).toBe("on");
  });
});

describe("subscribing", () => {
  it("does not subscribe when permission is refused", async () => {
    vi.stubGlobal("Notification", { requestPermission: async () => "denied" });
    await expect(subscribeThisDevice("AQID")).rejects.toBeInstanceOf(NotificationsBlockedError);
    expect(pushManager.subscribe).not.toHaveBeenCalled();
  });
  it("keeps a matching subscription and replaces one made with old keys", async () => {
    vi.stubGlobal("Notification", { requestPermission: async () => "granted" });
    subscription = saved("AQID");
    await expect(subscribeThisDevice("AQID")).resolves.toMatchObject({ subscription: { endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "p", auth: "a" } } });
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    pushManager.subscribe.mockResolvedValue(saved("BAUG"));
    await subscribeThisDevice("BAUG");
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(pushManager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: new Uint8Array([4, 5, 6]) });
  });
});

describe("whose notifications a browser receives", () => {
  it("stops at sign-out, and when another account signs in, but not when the sign-in expires", async () => {
    subscription = saved("AQID");
    await reconcileBrowserDataOwner("ada");
    rememberNotificationsOwner("ada");
    await reconcileBrowserDataOwner(null);
    await reconcileBrowserDataOwner("ada");
    expect(unsubscribe).not.toHaveBeenCalled();
    await reconcileBrowserDataOwner(null);
    await reconcileBrowserDataOwner("bo");
    await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce());
    rememberNotificationsOwner("bo");
    await clearBrowserDataForSignOut();
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });
});

it("takes away only this company's answered notices, and none that just arrived", async () => {
  const notice = (tag: string, path: string, receivedAt = 0) => ({ tag, data: { path, receivedAt }, close: vi.fn() });
  const readAt = 1_000_000;
  const answered = notice("card:a:1", "/PAP/for-you");
  notifications = [answered, notice("card:a:2", "/PAP/for-you"), notice("card:a:3", "/OTHER/for-you"), notice("test", "/PAP/for-you"), notice("card:a:4", "/PAP/for-you", readAt - 1_000)];
  await closeAnsweredNotifications({ companyPrefix: "PAP", waitingTags: new Set(["card:a:2"]), readAt });
  expect(notifications.filter((item) => item.close.mock.calls.length > 0)).toEqual([answered]);
});
