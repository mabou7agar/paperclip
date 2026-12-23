import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertHostProcessAllowed } from "@paperclipai/adapter-utils/host-process-policy";
import type { AdapterModel } from "@paperclipai/adapter-utils";
import { models as DIRECT_MODELS } from "../index.js";
import { sortClaudeModels } from "./model-order.js";

const ANTHROPIC_MODELS_ENDPOINT = "/v1/models";
const ANTHROPIC_MODELS_TIMEOUT_MS = 5000;
const ANTHROPIC_MODELS_CACHE_TTL_MS = 60_000;
const ANTHROPIC_API_VERSION = "2023-06-01";

/**
 * AWS Bedrock model IDs — region-qualified identifiers required by the Bedrock API. Listed in
 * the order the picker shows them (see model-order.ts): newest release of each family first,
 * then older releases grouped by family.
 */
const BEDROCK_MODELS: AdapterModel[] = [
  // Anthropic documents Fable 5.2 on Bedrock only by its global inference profile ID.
  { id: "global.anthropic.claude-fable-5-2", label: "Bedrock Fable 5.2" },
  // Fable 5.1's documented geo inference ID carries no -v1 suffix, unlike earlier entries.
  { id: "us.anthropic.claude-fable-5-1", label: "Bedrock Fable 5.1" },
  { id: "us.anthropic.claude-opus-5-5", label: "Bedrock Opus 5.5" },
  // Sonnet 5.5's documented Bedrock ID is dateless, like Fable 5.1 and Opus 5.5.
  { id: "us.anthropic.claude-sonnet-5-5", label: "Bedrock Sonnet 5.5" },
  { id: "us.anthropic.claude-haiku-5-5", label: "Bedrock Haiku 5.5" },
  { id: "us.anthropic.claude-fable-5", label: "Bedrock Fable 5" },
  { id: "us.anthropic.claude-opus-5", label: "Bedrock Opus 5" },
  { id: "us.anthropic.claude-opus-4-8", label: "Bedrock Opus 4.8" },
  { id: "us.anthropic.claude-opus-4-7", label: "Bedrock Opus 4.7" },
  { id: "us.anthropic.claude-opus-4-6-v1", label: "Bedrock Opus 4.6" },
  { id: "us.anthropic.claude-sonnet-5", label: "Bedrock Sonnet 5" },
  { id: "us.anthropic.claude-sonnet-4-6", label: "Bedrock Sonnet 4.6" },
  { id: "us.anthropic.claude-sonnet-4-5-20250929-v2:0", label: "Bedrock Sonnet 4.5" },
  { id: "us.anthropic.claude-haiku-4-5-20251001-v1:0", label: "Bedrock Haiku 4.5" },
];

let cached: { keyFingerprint: string; baseUrl: string; expiresAt: number; models: AdapterModel[] } | null = null;
let subscriptionCached: { expiresAt: number; models: AdapterModel[] } | null = null;
// Listing through the subscription starts a short-lived Claude process, so keep
// the answer longer than the API listing.
const SUBSCRIPTION_MODELS_CACHE_TTL_MS = 30 * 60_000;
const SUBSCRIPTION_MODELS_TIMEOUT_MS = 20_000;

function isBedrockEnv(): boolean {
  return (
    process.env.CLAUDE_CODE_USE_BEDROCK === "1" ||
    process.env.CLAUDE_CODE_USE_BEDROCK === "true" ||
    (typeof process.env.ANTHROPIC_BEDROCK_BASE_URL === "string" &&
      process.env.ANTHROPIC_BEDROCK_BASE_URL.trim().length > 0)
  );
}

function fingerprint(apiKey: string): string {
  const digest = createHash("sha256").update(apiKey).digest("base64url").slice(0, 16);
  return `${apiKey.length}:${digest}`;
}

function dedupeModels(models: AdapterModel[]): AdapterModel[] {
  const seen = new Set<string>();
  const deduped: AdapterModel[] = [];
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push({ id, label: model.label.trim() || id });
  }
  return deduped;
}

function mergedWithFallback(models: AdapterModel[]): AdapterModel[] {
  // The Anthropic API returns models in its own order; the picker shows the curated one.
  return sortClaudeModels(dedupeModels([
    ...models,
    ...DIRECT_MODELS,
  ]));
}

function resolveAnthropicApiKey(): string | null {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  return apiKey && apiKey.length > 0 ? apiKey : null;
}

export function canDiscoverClaudeModels(): boolean {
  // An API key lists models from Anthropic; without one the signed-in
  // subscription lists them through the bundled Claude.
  return !isBedrockEnv() && (resolveAnthropicApiKey() !== null || subscriptionDiscoveryEnabled());
}

function resolveAnthropicBaseUrl(): string {
  const baseUrl = process.env.ANTHROPIC_BASE_URL?.trim();
  return baseUrl && baseUrl.length > 0 ? baseUrl.replace(/\/+$/, "") : "https://api.anthropic.com";
}

async function fetchAnthropicModels(apiKey: string, baseUrl: string): Promise<AdapterModel[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ANTHROPIC_MODELS_TIMEOUT_MS);
  try {
    const response = await fetch(`${baseUrl}${ANTHROPIC_MODELS_ENDPOINT}`, {
      headers: {
        "anthropic-version": ANTHROPIC_API_VERSION,
        "x-api-key": apiKey,
      },
      signal: controller.signal,
    });
    if (!response.ok) return [];

    const payload = (await response.json()) as { data?: unknown };
    const data = Array.isArray(payload.data) ? payload.data : [];
    const models: AdapterModel[] = [];
    for (const item of data) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as { id?: unknown; display_name?: unknown };
      if (typeof record.id !== "string" || record.id.trim().length === 0) continue;
      const displayName =
        typeof record.display_name === "string" && record.display_name.trim().length > 0
          ? record.display_name
          : record.id;
      models.push({
        id: record.id,
        label: displayName,
      });
    }
    return dedupeModels(models);
  } catch (error) {
    console.warn("[paperclip] Claude model discovery failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

const FAMILY_LABELS: Record<string, string> = { opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", fable: "Fable", mythos: "Mythos" };

/** "claude-opus-5-6" -> "Claude Opus 5.6"; known IDs keep their curated label. */
export function claudeModelLabel(id: string): string {
  const known = DIRECT_MODELS.find((model) => model.id === id);
  if (known) return known.label;
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(id);
  if (!match) return id;
  const family = FAMILY_LABELS[match[1]] ?? match[1].charAt(0).toUpperCase() + match[1].slice(1);
  return `Claude ${family} ${match[3] ? `${match[2]}.${match[3]}` : match[2]}`;
}

type SubscriptionModelInfo = { value?: unknown; resolvedModel?: unknown };

/** Map the bundled Claude's supportedModels() answer to concrete model IDs. */
export function subscriptionModelsFromSupported(rows: readonly SubscriptionModelInfo[]): AdapterModel[] {
  const models: AdapterModel[] = [];
  for (const row of rows) {
    for (const candidate of [row.resolvedModel, row.value]) {
      if (typeof candidate !== "string") continue;
      const id = candidate.trim().replace(/\[1m\]$/, "");
      if (/^claude-[a-z0-9-]+$/.test(id)) models.push({ id, label: claudeModelLabel(id) });
    }
  }
  return dedupeModels(models);
}

/**
 * The bundled Claude Agent SDK lists the models the signed-in subscription can
 * use (the same list as `/model`), without an API key. The SDK ships with the
 * ACP bridge this adapter depends on; resolve it from there.
 */
async function fetchSubscriptionModels(): Promise<AdapterModel[]> {
  let close: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    await assertHostProcessAllowed();
    const requireFromHere = createRequire(import.meta.url);
    const bridgeDir = path.dirname(realpathSync(requireFromHere.resolve("@agentclientprotocol/claude-agent-acp/package.json")));
    const sdkEntry = path.join(bridgeDir, "..", "..", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");
    const sdk = (await import(pathToFileURL(sdkEntry).href)) as {
      query: (input: { prompt: AsyncIterable<unknown>; options?: Record<string, unknown> }) => {
        supportedModels(): Promise<SubscriptionModelInfo[]>;
        close?: () => void;
      };
    };
    async function* idle(): AsyncGenerator<never> { await new Promise<never>(() => {}); }
    const session = sdk.query({ prompt: idle(), options: { cwd: os.tmpdir(), settingSources: [] } });
    close = () => { try { session.close?.(); } catch { /* already gone */ } };
    const rows = await Promise.race([
      session.supportedModels(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), SUBSCRIPTION_MODELS_TIMEOUT_MS); }),
    ]);
    return subscriptionModelsFromSupported(Array.isArray(rows) ? rows : []);
  } catch (error) {
    console.warn("[paperclip] Claude subscription model discovery failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  } finally {
    if (timer) clearTimeout(timer);
    close?.();
  }
}

// Tests never start a real Claude process unless they inject a loader.
let subscriptionModelLoader: (() => Promise<AdapterModel[]>) | null = null;

export function setClaudeSubscriptionModelLoaderForTests(loader: (() => Promise<AdapterModel[]>) | null) {
  subscriptionModelLoader = loader;
  subscriptionCached = null;
}

function subscriptionDiscoveryEnabled(): boolean {
  if (subscriptionModelLoader) return true;
  if (process.env.PAPERCLIP_CLAUDE_SUBSCRIPTION_MODELS === "0") return false;
  return !process.env.VITEST;
}

async function loadSubscriptionModels(fallback: AdapterModel[], forceRefresh: boolean): Promise<AdapterModel[]> {
  if (!subscriptionDiscoveryEnabled()) return fallback;
  const now = Date.now();
  if (!forceRefresh && subscriptionCached && subscriptionCached.expiresAt > now) return subscriptionCached.models;
  const discovered = await (subscriptionModelLoader ?? fetchSubscriptionModels)();
  if (discovered.length > 0) {
    const merged = mergedWithFallback(discovered);
    subscriptionCached = { expiresAt: now + SUBSCRIPTION_MODELS_CACHE_TTL_MS, models: merged };
    return merged;
  }
  return subscriptionCached?.models ?? fallback;
}

async function loadClaudeModels(options?: { forceRefresh?: boolean }): Promise<AdapterModel[]> {
  if (isBedrockEnv()) return sortClaudeModels(dedupeModels(BEDROCK_MODELS));

  const fallback = sortClaudeModels(dedupeModels(DIRECT_MODELS));
  const apiKey = resolveAnthropicApiKey();
  if (!apiKey) return loadSubscriptionModels(fallback, options?.forceRefresh === true);

  const now = Date.now();
  const baseUrl = resolveAnthropicBaseUrl();
  const keyFingerprint = fingerprint(apiKey);
  if (
    options?.forceRefresh !== true &&
    cached &&
    cached.keyFingerprint === keyFingerprint &&
    cached.baseUrl === baseUrl &&
    cached.expiresAt > now
  ) {
    return cached.models;
  }

  const fetched = await fetchAnthropicModels(apiKey, baseUrl);
  if (fetched.length > 0) {
    const merged = mergedWithFallback(fetched);
    cached = {
      keyFingerprint,
      baseUrl,
      expiresAt: now + ANTHROPIC_MODELS_CACHE_TTL_MS,
      models: merged,
    };
    return merged;
  }

  if (cached && cached.keyFingerprint === keyFingerprint && cached.baseUrl === baseUrl && cached.models.length > 0) {
    return cached.models;
  }

  return fallback;
}

/**
 * Return the model list appropriate for the current auth mode.
 * When Bedrock env vars are detected, returns Bedrock-native model IDs;
 * otherwise returns standard Anthropic API model IDs.
 */
export async function listClaudeModels(): Promise<AdapterModel[]> {
  return loadClaudeModels();
}

export async function refreshClaudeModels(): Promise<AdapterModel[]> {
  return loadClaudeModels({ forceRefresh: true });
}

export function resetClaudeModelsCacheForTests() {
  cached = null;
  subscriptionCached = null;
}

/** Check whether a model ID is a Bedrock-native identifier (not an Anthropic API short name). */
/** Bedrock model IDs use region-qualified prefixes (e.g. us.anthropic.*, eu.anthropic.*) or ARNs. */
export function isBedrockModelId(model: string): boolean {
  return /^\w+\.anthropic\./.test(model) || model.startsWith("arn:aws:bedrock:");
}
