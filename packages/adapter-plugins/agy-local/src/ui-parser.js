// Browser-side transcript parser for agy stream-json output.
// Contract: zero imports, no side effects, never throws.

function parseLine(line, ts) {
  try {
    const trimmed = String(line || "").trim();
    if (!trimmed) return [];
    if (trimmed.charAt(0) !== "{") return [{ kind: "stdout", ts: ts, text: trimmed }];
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch (e) {
      return [{ kind: "stdout", ts: ts, text: trimmed }];
    }
    const kind = event && event.event;
    if (kind === "init") {
      const id = event.conversation_id || (event.init && event.init.conversation_id) || "";
      return [{ kind: "system", ts: ts, text: "Antigravity conversation " + id }];
    }
    if (kind === "result") {
      const r = event.result || {};
      const parts = ["status=" + (r.status || "unknown")];
      if (typeof r.duration_seconds === "number") parts.push(r.duration_seconds.toFixed(1) + "s");
      if (r.conversation_id) parts.push("conversation=" + r.conversation_id);
      return [{ kind: "system", ts: ts, text: parts.join(" ") }];
    }
    if (kind === "error") {
      const msg = (event.error && event.error.message) || event.message || (typeof event.error === "string" ? event.error : "Antigravity error");
      return [{ kind: "stderr", ts: ts, text: String(msg) }];
    }
    if (kind === "step_update") {
      const s = event.step_update || {};
      const state = String(s.state || "").toUpperCase();
      const id = (s.conversation_id || "agy") + "-" + String(s.step_index);
      if (s.step_type === "agent_response") {
        const out = [];
        if (typeof s.thinking_delta === "string" && s.thinking_delta) out.push({ kind: "thinking", ts: ts, text: s.thinking_delta, delta: true });
        if (typeof s.text_delta === "string" && s.text_delta) out.push({ kind: "assistant", ts: ts, text: s.text_delta, delta: true });
        return out;
      }
      if (s.step_type === "tool") {
        const info = s.tool_info || {};
        const name = s.tool_name || info.name || "tool";
        if (state === "ACTIVE") {
          return [{ kind: "tool_call", ts: ts, name: name, input: info.parameters || {}, toolUseId: id }];
        }
        const isError = state === "ERROR" || state === "FAILED";
        let content = info.output;
        if (typeof content !== "string") content = content == null ? state.toLowerCase() : JSON.stringify(content);
        if (typeof s.duration_seconds === "number") content += " (" + s.duration_seconds.toFixed(1) + "s)";
        return [{ kind: "tool_result", ts: ts, toolUseId: id, content: content, isError: isError }];
      }
      if (state === "ERROR" || state === "FAILED") {
        return [{ kind: "stderr", ts: ts, text: "Step " + s.step_index + " (" + (s.step_type || "step") + ") failed" }];
      }
      return [];
    }
    return [{ kind: "system", ts: ts, text: "event: " + (kind || "unknown") }];
  } catch (e) {
    return [{ kind: "stdout", ts: ts, text: String(line) }];
  }
}

export function parseStdoutLine(line, ts) {
  return parseLine(line, ts);
}

export function createStdoutParser() {
  return {
    parseLine: function (line, ts) {
      return parseLine(line, ts);
    },
    reset: function () {},
  };
}
