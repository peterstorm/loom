#!/usr/bin/env node
// Loom Antigravity CLI probe hook.
//
// Logs every hook payload to a fixed per-probe log directory and returns
// scripted decisions driven by <logdir>/control.json. The control file lets
// one installed plugin exercise deny / overwrite / auto_approve / injectSteps /
// overwriteResult / stop-continue / crash / empty-stdout / timeout scenarios
// without reinstalling the plugin.

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LOG_DIR = process.env.LOOM_PROBE_LOG_DIR || "/tmp/loom-agy-probe/logs";
mkdirSync(LOG_DIR, { recursive: true });

function readControl() {
  const path = join(LOG_DIR, "control.json");
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

function transcriptMeta(payload) {
  const path = payload?.transcriptPath;
  if (typeof path !== "string" || !existsSync(path)) return { exists: false };
  try {
    const content = readFileSync(path, "utf8");
    const lines = content.split("\n").filter((l) => l.trim().length > 0);
    const last = lines.length > 0 ? JSON.parse(lines[lines.length - 1]) : null;
    return {
      exists: true,
      bytes: statSync(path).size,
      lines: lines.length,
      last: last === null ? null : { step_index: last.step_index, source: last.source, type: last.type, status: last.status },
    };
  } catch (error) {
    return { exists: true, error: String(error) };
  }
}

function appendLog(event, raw, payload) {
  const meta = {
    event,
    loggedAt: new Date().toISOString(),
    pid: process.pid,
    ppid: process.ppid,
    cwd: process.cwd(),
    argv: process.argv.slice(2),
    transcript: transcriptMeta(payload),
    env: {
      LOOM_PROBE_LOG_DIR: process.env.LOOM_PROBE_LOG_DIR ?? null,
      PLUGIN_ROOT: process.env.PLUGIN_ROOT ?? null,
      PLUGIN_DATA: process.env.PLUGIN_DATA ?? null,
      ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID ?? null,
      GEMINI_PROJECT_DIR: process.env.GEMINI_PROJECT_DIR ?? null,
      GEMINI_SESSION_ID: process.env.GEMINI_SESSION_ID ?? null,
      PWD: process.env.PWD ?? null,
      HOME: process.env.HOME ?? null,
    },
  };
  appendFileSync(join(LOG_DIR, "events.jsonl"), JSON.stringify({ ...meta, payload }) + "\n");
  if (raw) appendFileSync(join(LOG_DIR, "raw.jsonl"), raw.trim() + "\n");
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function matches(pattern, value) {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return false;
  }
}

const raw = readFileSync(0, "utf8");
let payload = null;
try {
  payload = JSON.parse(raw);
} catch {
  appendLog("unparseable", raw, null);
  process.exit(0);
}

const event = payload?.hookEventName || payload?.hook_event_name || "unknown";
appendLog(event, raw, payload);

const control = readControl();

function maybeSleep(ms) {
  if (typeof control.sleepMs === "number" && control.sleepMs > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, control.sleepMs);
  }
}

function crashOrEmpty() {
  if (control.sleepMs) maybeSleep(control.sleepMs);
  if (control.crash) {
    process.stderr.write("probe hook: deliberate crash\n");
    process.exit(3);
  }
  if (control.emptyStdout) {
    process.exit(0);
  }
}

if (event === "PreToolUse") {
  crashOrEmpty();
  const name = payload?.toolCall?.name || payload?.tool_name || "";
  const deny = Array.isArray(control.deny) ? control.deny : [];
  const found = deny.find((d) => matches(d.tool, name));
  if (found) {
    emit({ decision: "deny", reason: found.reason || `probe deny ${name}` });
    process.exit(0);
  }
  if (control.overwrite && matches(control.overwrite.tool, name)) {
    emit({ overwrite: control.overwrite.args || {} });
    process.exit(0);
  }
  if (control.autoApprove) {
    emit({ decision: "auto_approve", reason: control.autoApproveReason || "probe auto approve" });
    process.exit(0);
  }
  if (control.permissionOverrides && Array.isArray(control.permissionOverrides)) {
    emit({ decision: "allow", permissionOverrides: control.permissionOverrides });
    process.exit(0);
  }
  emit({ decision: "allow" });
  process.exit(0);
}

if (event === "PostToolUse") {
  crashOrEmpty();
  if (typeof control.overwriteResult === "string") {
    emit({ overwriteResult: control.overwriteResult });
    process.exit(0);
  }
  emit({});
  process.exit(0);
}

if (event === "PreInvocation") {
  crashOrEmpty();
  const steps = [];
  if (typeof control.injectPreInvocation === "string") {
    steps.push({ systemMessage: { systemMessage: control.injectPreInvocation } });
  }
  if (typeof control.injectUserMessage === "string") {
    steps.push({ userMessage: control.injectUserMessage });
  }
  const out = {};
  if (steps.length > 0) out.injectSteps = steps;
  if (control.terminationBehavior) out.terminationBehavior = control.terminationBehavior;
  emit(out);
  process.exit(0);
}

if (event === "PostInvocation") {
  crashOrEmpty();
  const out = {};
  if (typeof control.injectPostInvocation === "string") {
    out.injectSteps = [{ systemMessage: { systemMessage: control.injectPostInvocation } }];
  }
  if (control.postInvocationTermination) out.terminationBehavior = control.postInvocationTermination;
  emit(out);
  process.exit(0);
}

if (event === "SessionStart") {
  crashOrEmpty();
  const out = {};
  if (typeof control.injectSessionStart === "string") {
    out.injectSteps = [{ systemMessage: { systemMessage: control.injectSessionStart } }];
  }
  emit(out);
  process.exit(0);
}

if (event === "Stop") {
  crashOrEmpty();
  if (control.stopContinue) {
    const counterPath = join(LOG_DIR, "stop-counter");
    const count = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8") || "0") : 0;
    writeFileSync(counterPath, String(count + 1));
    if (count < (control.stopContinueMax ?? 1)) {
      emit({ decision: "continue", reason: control.stopContinueReason || "probe stop continue" });
      process.exit(0);
    }
  }
  if (control.stopDecision === "continue") {
    emit({ decision: "continue", reason: control.stopReason || "probe stop continue" });
    process.exit(0);
  }
  emit({});
  process.exit(0);
}

emit({});
process.exit(0);
