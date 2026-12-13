// Paperclip server module for Google's Antigravity CLI (`agy`).
// Local execution only. Plain ESM JavaScript; @paperclipai/adapter-utils is
// resolved through a node_modules symlink to Paperclip's own copy (see install.sh).
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  asBoolean,
  asNumber,
  asString,
  asStringArray,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  ensureAbsoluteDirectory,
  ensurePathInEnv,
  hydrateFreshSessionHandoff,
  isPaperclipRecoveryWakePayload,
  joinPromptSections,
  parseObject,
  readPaperclipIssueWorkModeFromContext,
  refreshPaperclipWorkspaceEnvForExecution,
  renderTemplate,
  runChildProcess,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
} from "@paperclipai/adapter-utils/server-utils";
import { type, DEFAULT_AGY_MODEL } from "./constants.js";

const QUOTA_PATTERN =
  /quota|rate[\s_-]?limit|resource[\s_-]?exhausted|weekly limit|limit (?:reached|exceeded)|too many requests|\b429\b/i;
const AUTH_PATTERN = /not signed in|sign in required|unauthenticated|login required|invalid credentials/i;

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function resolveAgyCommand(config) {
  const configured = nonEmpty(config?.command);
  if (configured) return configured;
  const local = path.join(os.homedir(), ".local", "bin", "agy");
  return existsSync(local) ? local : "agy";
}

/** Parse `agy --output-format stream-json` stdout. */
export function parseAgyStream(stdout) {
  let conversationId = null;
  let resultEvent = null;
  const errors = [];
  let hasTerminalError = false;
  const textParts = [];
  const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  for (const raw of String(stdout ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const kind = event?.event;
    if (kind === "init") {
      conversationId = nonEmpty(event.conversation_id) ?? conversationId;
    } else if (kind === "step_update") {
      const step = event.step_update ?? {};
      conversationId = nonEmpty(step.conversation_id) ?? conversationId;
      if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
        textParts.push(step.text_delta);
      }
      // Each finished step reports its own usage; summing them gives this
      // run's usage (the final result reports a whole-conversation total).
      if (step.state === "DONE" && step.usage) {
        usage.inputTokens += asNumber(step.usage.input_tokens, 0);
        usage.outputTokens += asNumber(step.usage.output_tokens, 0) + asNumber(step.usage.thinking_tokens, 0);
        usage.cachedInputTokens += asNumber(step.usage.cache_read_tokens, 0);
      }
      const state = String(step.state ?? "").toUpperCase();
      if (state === "ERROR" || state === "FAILED") {
        const msg = nonEmpty(step.error) ?? nonEmpty(step.error_message) ?? nonEmpty(step.tool_info?.output);
        if (msg) errors.push(msg);
      }
    } else if (kind === "result") {
      resultEvent = event.result ?? {};
      conversationId = nonEmpty(resultEvent.conversation_id) ?? conversationId;
    } else if (kind === "error") {
      hasTerminalError = true;
      const msg =
        nonEmpty(event.error?.message) ?? nonEmpty(event.message) ?? nonEmpty(event.error) ?? JSON.stringify(event);
      errors.push(msg);
    }
  }
  const response = nonEmpty(resultEvent?.response) ?? nonEmpty(textParts.join(""));
  const status = nonEmpty(resultEvent?.status);
  // Only the explicit, normally completed terminal response is publishable.
  // Summary fallbacks can contain partial output and remain activity-only.
  const finishedReason = resultEvent?.finished_reason == null
    ? null
    : nonEmpty(resultEvent.finished_reason) ?? "unknown";
  const finalResponse = status === "SUCCESS" && !finishedReason && !hasTerminalError
    ? nonEmpty(resultEvent?.response)
    : null;
  return {
    conversationId,
    status,
    succeeded: status === "SUCCESS",
    summary: response ?? "",
    finalResponse,
    finishedReason,
    errorMessage: errors.length > 0 ? errors[errors.length - 1] : null,
    usage,
    hasResult: resultEvent !== null,
  };
}

function firstLine(text) {
  return String(text ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
}

export const sessionCodec = {
  deserialize(raw) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const sessionId = nonEmpty(raw.sessionId) ?? nonEmpty(raw.conversationId);
    if (!sessionId) return null;
    const cwd = nonEmpty(raw.cwd);
    return { sessionId, ...(cwd ? { cwd } : {}) };
  },
  serialize(params) {
    if (!params) return null;
    const sessionId = nonEmpty(params.sessionId) ?? nonEmpty(params.conversationId);
    if (!sessionId) return null;
    const cwd = nonEmpty(params.cwd);
    return { sessionId, ...(cwd ? { cwd } : {}) };
  },
  getDisplayId(params) {
    return params ? nonEmpty(params.sessionId) ?? nonEmpty(params.conversationId) : null;
  },
};

async function readInstructions(filePath, onLog) {
  if (!filePath) return "";
  try {
    const text = await fs.readFile(filePath, "utf8");
    return text.trim() ? `Agent instructions (from ${filePath}):\n\n${text.trim()}` : "";
  } catch (error) {
    await onLog("stderr", `[paperclip] Could not read instructions file ${filePath}: ${error?.message ?? error}\n`);
    return "";
  }
}

export async function execute(ctx) {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;
  const target = ctx.executionTarget;
  if (target && target.kind && target.kind !== "local") {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "agy_remote_unsupported",
      errorFamily: "configuration",
      errorMessage: "The Antigravity adapter runs on the Paperclip host only. Remove the remote execution target.",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    };
  }

  const command = resolveAgyCommand(config);
  const model = asString(config.model, DEFAULT_AGY_MODEL).trim();
  const effort = asString(config.effort, "").trim();
  const mode = asString(config.mode, "").trim();
  const skipPermissions = asBoolean(config.skipPermissions, false);
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);
  const promptTemplate = asString(config.promptTemplate, DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE);

  const workspace = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspace.cwd, "");
  const workspaceSource = asString(workspace.source, "");
  const configuredCwd = asString(config.cwd, "");
  const effectiveWorkspaceCwd = workspaceSource === "agent_home" && configuredCwd ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });

  const envConfig = parseObject(config.env);
  const env = {
    ...buildPaperclipEnv(agent, ctx.agentIdentity),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
  };
  env.PAPERCLIP_RUN_ID = runId;
  const taskId = nonEmpty(context.taskId) ?? nonEmpty(context.issueId);
  if (taskId) env.PAPERCLIP_TASK_ID = taskId;
  const wakeReason = nonEmpty(context.wakeReason);
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
  const wakeCommentId = nonEmpty(context.wakeCommentId) ?? nonEmpty(context.commentId);
  if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  const approvalId = nonEmpty(context.approvalId);
  if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;
  const approvalStatus = nonEmpty(context.approvalStatus);
  if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
  const workMode = readPaperclipIssueWorkModeFromContext(context);
  if (workMode) env.PAPERCLIP_ISSUE_WORK_MODE = workMode;
  if (Array.isArray(context.issueIds) && context.issueIds.length > 0) {
    env.PAPERCLIP_LINKED_ISSUE_IDS = context.issueIds.filter((v) => typeof v === "string").join(",");
  }
  refreshPaperclipWorkspaceEnvForExecution({
    env,
    envConfig,
    workspaceCwd: effectiveWorkspaceCwd,
    workspaceSource,
    workspaceId: asString(workspace.workspaceId, ""),
    workspaceRepoUrl: asString(workspace.repoUrl, ""),
    workspaceRepoRef: asString(workspace.repoRef, ""),
    workspaceHints: Array.isArray(context.paperclipWorkspaces)
      ? context.paperclipWorkspaces.filter((v) => typeof v === "object" && v !== null)
      : [],
    agentHome: asString(workspace.agentHome, ""),
    executionTargetIsRemote: false,
    executionCwd: cwd,
  });
  if (authToken) env.PAPERCLIP_API_KEY = authToken;
  const localBin = path.join(os.homedir(), ".local", "bin");
  const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
  env.PATH = `${localBin}:${runtimeEnv.PATH ?? ""}`;

  const saved = parseObject(runtime.sessionParams);
  const savedSessionId = asString(saved.sessionId, runtime.sessionId ?? "");
  const savedCwd = asString(saved.cwd, "");
  const canResume = savedSessionId.length > 0 && (!savedCwd || path.resolve(savedCwd) === path.resolve(cwd));
  if (savedSessionId && !canResume) {
    await onLog("stdout", `[paperclip] Antigravity conversation ${savedSessionId} belongs to ${savedCwd}; starting fresh in ${cwd}.\n`);
  }
  const resumeId = canResume ? savedSessionId : null;

  await hydrateFreshSessionHandoff(ctx, { resumedSession: Boolean(resumeId) });
  const sections = selectPaperclipPromptSections(context, {
    resumedSession: Boolean(resumeId),
    includeCommunicationGuidance: false,
  });
  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };
  const renderedTemplate =
    (Boolean(resumeId) && sections.wakePrompt.length > 0) || isPaperclipRecoveryWakePayload(context.paperclipWake)
      ? ""
      : renderTemplate(promptTemplate, templateData);
  const instructions = resumeId ? "" : await readInstructions(asString(config.instructionsFilePath, "").trim(), onLog);
  const apiNote =
    env.PAPERCLIP_API_URL && env.PAPERCLIP_API_KEY
      ? "Paperclip API access: use shell commands with curl and the PAPERCLIP_API_URL / PAPERCLIP_API_KEY environment variables. Send the X-Paperclip-Run-Id header ($PAPERCLIP_RUN_ID) on every request that changes something."
      : "";
  const prompt = joinPromptSections([
    instructions,
    selectInitialCommunicationGuidance(context, { resumedSession: Boolean(resumeId) }),
    sections.wakePrompt,
    sections.taskContextNote,
    asString(context.paperclipSessionHandoffMarkdown, "").trim(),
    apiNote,
    renderedTemplate,
  ]);

  const args = ["-p", prompt, "--output-format", "stream-json"];
  if (resumeId) args.push("--conversation", resumeId);
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  if (mode) args.push("--mode", mode);
  if (skipPermissions) args.push("--dangerously-skip-permissions");
  const extraArgs = asStringArray(config.extraArgs);
  if (extraArgs.length > 0) args.push(...extraArgs);

  if (onMeta) {
    await onMeta({
      adapterType: type,
      command,
      cwd,
      commandNotes: [
        "Prompt passed with agy -p; output read as stream-json.",
        resumeId ? `Resuming Antigravity conversation ${resumeId}.` : "Fresh Antigravity conversation.",
        skipPermissions ? "Tool approvals skipped (skipPermissions on)." : "Tool approvals not skipped.",
      ],
      commandArgs: args.map((value, index) => (index === 1 ? `<prompt ${prompt.length} chars>` : value)),
      prompt,
      context,
    });
  }

  const proc = await runChildProcess(runId, command, args, {
    cwd,
    env,
    timeoutSec,
    graceSec,
    onLog,
    onSpawn,
    stdin: "",
  });
  const parsed = parseAgyStream(proc.stdout);
  const combined = `${proc.stdout}\n${proc.stderr}`;
  const endedEarly = ["print_timeout", "interrupted", "error"].includes(parsed.finishedReason);
  const failed = proc.timedOut || Boolean(proc.signal) || (proc.exitCode ?? 0) !== 0 || endedEarly || (parsed.hasResult && !parsed.succeeded) || !parsed.hasResult;
  const quota = failed && QUOTA_PATTERN.test(parsed.errorMessage ?? combined);
  const auth = failed && !quota && AUTH_PATTERN.test(combined);
  const errorMessage = !failed
    ? null
    : proc.timedOut
      ? `Timed out after ${timeoutSec}s`
      : (parsed.finishedReason ? `Antigravity turn ended early (${parsed.finishedReason}).` : null) || parsed.errorMessage ||
        (parsed.status && parsed.status !== "SUCCESS" ? `Antigravity finished with status ${parsed.status}` : "") ||
        firstLine(proc.stderr) ||
        `agy exited with code ${proc.exitCode ?? -1}`;

  const sessionId = parsed.conversationId ?? resumeId;
  return {
    exitCode: failed && (proc.exitCode ?? 0) === 0 ? 1 : proc.exitCode,
    signal: proc.signal,
    timedOut: proc.timedOut,
    errorMessage,
    errorCode: quota ? "agy_quota_exhausted" : auth ? "agy_auth_required" : null,
    errorFamily: quota ? "provider_quota" : auth ? "configuration" : null,
    usage: parsed.usage,
    usageBasis: "per_run",
    sessionId,
    sessionParams: sessionId ? { sessionId, cwd } : null,
    sessionDisplayId: sessionId,
    provider: "google",
    biller: "antigravity",
    model,
    billingType: "subscription",
    costUsd: null,
    summary: parsed.summary,
    resultJson: {
      status: parsed.status,
      ...(!failed && !proc.signal && parsed.finalResponse
        ? { finalResponse: { disposition: "final", text: parsed.finalResponse } }
        : {}),
      ...(failed ? { stderr: String(proc.stderr ?? "").slice(-4000) } : {}),
    },
  };
}

function run(command, args, opts) {
  return new Promise((resolve) => {
    execFile(command, args, { ...opts, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ error, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

export async function testEnvironment(ctx) {
  const checks = [];
  const config = ctx.config ?? {};
  const command = resolveAgyCommand(config);
  const target = ctx.executionTarget;
  if (target && target.kind && target.kind !== "local") {
    checks.push({ level: "error", code: "agy_remote_unsupported", message: "The Antigravity adapter runs on the Paperclip host only." });
  } else {
    const version = await run(command, ["--version"], { timeout: 20000 });
    if (version.error) {
      checks.push({
        level: "error",
        code: "agy_missing",
        message: `Antigravity CLI not found at ${command}.`,
        hint: "Install it on the host: curl -fsSL https://antigravity.google/cli/install.sh | bash",
      });
    } else {
      checks.push({ level: "info", code: "agy_detected", message: `Antigravity CLI ${firstLine(version.stdout)} found at ${command}.` });
      const probeArgs = ["-p", "Reply with exactly: hello", "--output-format", "stream-json", "--print-timeout", "90s"];
      const model = nonEmpty(config.model);
      if (model) probeArgs.push("--model", model);
      const probe = await run(command, probeArgs, { timeout: 120000, cwd: os.tmpdir() });
      const parsed = parseAgyStream(probe.stdout);
      if (parsed.succeeded && parsed.finalResponse) {
        checks.push({ level: "info", code: "agy_hello_probe_passed", message: "Antigravity answered a test prompt with the host's Google sign-in." });
      } else {
        const text = `${probe.stdout}\n${probe.stderr}`;
        checks.push({
          level: "error",
          code: QUOTA_PATTERN.test(text) ? "agy_quota_exhausted" : AUTH_PATTERN.test(text) ? "agy_auth_required" : "agy_hello_probe_failed",
          message: `Antigravity test prompt failed: ${parsed.errorMessage || firstLine(probe.stderr) || probe.error?.message || "no result"}`,
          hint: "Sign in once on the host by running agy interactively, then retry.",
        });
      }
    }
  }
  return {
    adapterType: ctx.adapterType,
    status: checks.some((c) => c.level === "error") ? "fail" : checks.some((c) => c.level === "warn") ? "warn" : "pass",
    checks,
    testedAt: new Date().toISOString(),
  };
}

// createServerAdapter lives in index.js: Paperclip's hot reload re-imports
// only the package entry, so registration fields must be defined there.
