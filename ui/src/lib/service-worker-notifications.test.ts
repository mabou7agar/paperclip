// @vitest-environment node
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

const ORIGIN = "https://example.test";

function worker(options: { windows?: any[]; shown?: Array<{ tag: string; close: () => void }> } = {}) {
  const handlers = new Map<string, (event: any) => void>();
  const caches = { keys: vi.fn(async () => []), open: vi.fn(), match: vi.fn() };
  const fetch = vi.fn();
  const showNotification = vi.fn().mockResolvedValue(undefined);
  const subscribe = vi.fn();
  const openWindow = vi.fn().mockResolvedValue(null);
  const setAppBadge = vi.fn().mockResolvedValue(undefined);
  const self = {
    location: { origin: ORIGIN },
    navigator: { setAppBadge },
    addEventListener: (type: string, handler: (event: any) => void) => handlers.set(type, handler),
    registration: {
      showNotification,
      getNotifications: async ({ tag }: { tag: string }) => (options.shown ?? []).filter((item) => item.tag === tag),
      pushManager: { subscribe },
    },
    clients: { matchAll: async () => options.windows ?? [], openWindow },
  };
  vm.runInNewContext(
    readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8").replace("__PAPERCLIP_BUILD_ID__", "fixture"),
    { self, URL, Response, fetch, caches, MessageChannel, atob, Uint8Array, setTimeout: (run: () => void) => setTimeout(run, 5), clearTimeout },
  );
  const dispatch = async (type: string, event: Record<string, unknown> = {}) => {
    let work: Promise<unknown> = Promise.resolve();
    handlers.get(type)!({ ...event, waitUntil: (promise: Promise<unknown>) => { work = promise; } });
    await work;
  };
  const push = (message: unknown) => dispatch("push", { data: { json: () => typeof message === "string" ? JSON.parse(message) : message } });
  const click = (path: unknown) => {
    const close = vi.fn();
    return dispatch("notificationclick", { notification: { close, data: { path } } }).then(() => close);
  };
  return { push, click, dispatch, caches, fetch, showNotification, subscribe, openWindow, setAppBadge };
}

function appWindow(overrides: Record<string, unknown> = {}) {
  const client: any = {
    url: `${ORIGIN}/PAP/issues`, focused: false, visibilityState: "hidden",
    navigate: vi.fn(async () => client),
    postMessage: vi.fn((_message: unknown, [port]: MessagePort[]) => port!.postMessage("opened")),
    ...overrides,
  };
  client.focus = vi.fn(async () => client);
  return client;
}

describe("service worker push", () => {
  it("shows the card, sets the badge, and stores nothing", async () => {
    const w = worker();
    await w.push({ version: 1, title: "Question for you · PAP-1", body: "Which plan?", url: "/PAP/for-you?card=a%3Ab", tag: "card:a:b", badge: 2 });
    expect(w.showNotification).toHaveBeenCalledWith("Question for you · PAP-1", expect.objectContaining({
      body: "Which plan?", tag: "card:a:b", data: { path: "/PAP/for-you?card=a%3Ab", receivedAt: expect.any(Number) },
    }));
    expect(w.setAppBadge).toHaveBeenCalledWith(2);
    expect(w.caches.open).not.toHaveBeenCalled();
    expect(w.fetch).not.toHaveBeenCalled();
  });

  it.each(["not json", "null", "[]", "{\"title\":7}"])("still shows a notice for an unreadable push: %s", async (body) => {
    const w = worker();
    await w.push(body);
    expect(w.showNotification).toHaveBeenCalledWith("Paperclip needs you", expect.objectContaining({ data: expect.objectContaining({ path: "/" }) }));
    expect(w.setAppBadge).not.toHaveBeenCalled();
  });

  it("closes the notices of answered cards before showing the new one", async () => {
    const answered = { tag: "card:a:old", close: vi.fn() };
    const other = { tag: "card:a:other", close: vi.fn() };
    const w = worker({ shown: [answered, other] });
    await w.push({ title: "New", close: ["card:a:old", 4, ""] });
    expect(answered.close).toHaveBeenCalledOnce();
    expect(other.close).not.toHaveBeenCalled();
    // Chromium drops a notification when the list is read right after showing it.
    expect(answered.close.mock.invocationCallOrder[0]).toBeLessThan(w.showNotification.mock.invocationCallOrder[0]!);
  });
});

describe("service worker notification tap", () => {
  it("goes to the card inside an open window without loading the page again", async () => {
    const hidden = appWindow();
    const visible = appWindow({ visibilityState: "visible" });
    const w = worker({ windows: [hidden, visible] });
    const close = await w.click("/PAP/for-you?card=a%3Ab");
    expect(close).toHaveBeenCalledOnce();
    expect(visible.focus).toHaveBeenCalledOnce();
    expect(visible.postMessage).toHaveBeenCalledWith({ type: "paperclip:open-notification", path: "/PAP/for-you?card=a%3Ab" }, expect.anything());
    expect(visible.navigate).not.toHaveBeenCalled();
    expect(hidden.focus).not.toHaveBeenCalled();
    expect(w.openWindow).not.toHaveBeenCalled();
  });

  it("loads the page when the open window does not answer, and opens one when it cannot", async () => {
    const silent = appWindow({ postMessage: vi.fn() });
    await worker({ windows: [silent] }).click("/PAP/for-you");
    expect(silent.navigate).toHaveBeenCalledWith("/PAP/for-you");

    const uncontrolled = appWindow({ postMessage: vi.fn(), navigate: vi.fn().mockRejectedValue(new TypeError("not controlled")) });
    const w = worker({ windows: [uncontrolled] });
    await w.click("/PAP/for-you");
    expect(w.openWindow).toHaveBeenCalledWith("/PAP/for-you");
  });

  it("opens a window when none is open", async () => {
    const w = worker();
    await w.click("/PAP/for-you");
    expect(w.openWindow).toHaveBeenCalledWith("/PAP/for-you");
  });

  it.each(["https://evil.test/", "//evil.test/", "/\\evil.test/", "javascript:alert(1)", "PAP/for-you", undefined, 3])(
    "never leaves this site: %s", async (path) => {
      const w = worker();
      await w.click(path);
      expect(w.openWindow).toHaveBeenCalledWith("/");
    });
});

describe("service worker subscription renewal", () => {
  const renewed = { toJSON: () => ({ endpoint: "https://fcm.googleapis.com/new", expirationTime: null, keys: { p256dh: "p", auth: "a" } }) };
  const event = { oldSubscription: { endpoint: "https://fcm.googleapis.com/old" }, newSubscription: null };

  it("subscribes again and tells the server which device it was", async () => {
    const w = worker();
    w.fetch.mockResolvedValueOnce(Response.json({ enabled: true, publicKey: "AQID", devices: [] })).mockResolvedValueOnce(Response.json({}));
    w.subscribe.mockResolvedValue(renewed);
    await w.dispatch("pushsubscriptionchange", event);
    expect(w.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: new Uint8Array([1, 2, 3]) });
    const [url, init] = w.fetch.mock.calls[1]!;
    expect(url).toBe("/api/web-push/renew");
    expect(JSON.parse(init.body)).toEqual({
      previousEndpoint: "https://fcm.googleapis.com/old",
      subscription: { endpoint: "https://fcm.googleapis.com/new", keys: { p256dh: "p", auth: "a" } },
    });
  });

  it("does nothing when notifications are off, signed out or offline", async () => {
    for (const answer of [
      () => Promise.resolve(Response.json({ enabled: false, publicKey: null })),
      () => Promise.resolve(new Response("", { status: 401 })),
      () => Promise.reject(new TypeError("offline")),
    ]) {
      const w = worker();
      w.fetch.mockImplementation(answer);
      await w.dispatch("pushsubscriptionchange", event);
      expect(w.subscribe).not.toHaveBeenCalled();
      expect(w.fetch).toHaveBeenCalledOnce();
    }
  });
});
