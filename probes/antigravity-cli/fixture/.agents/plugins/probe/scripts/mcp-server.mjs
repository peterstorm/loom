#!/usr/bin/env node
// Minimal stdio MCP echo server for the Loom Antigravity probe.
// Logs lifecycle + calls to the probe log directory and exposes one tool,
// `probe_echo`, that returns its arguments plus the server's pid.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const LOG_DIR = process.env.LOOM_PROBE_LOG_DIR || "/tmp/loom-agy-probe/logs";
mkdirSync(LOG_DIR, { recursive: true });

function log(entry) {
  appendFileSync(join(LOG_DIR, "mcp.jsonl"), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry }) + "\n");
}

log({ event: "start", cwd: process.cwd(), env: { PLUGIN_ROOT: process.env.PLUGIN_ROOT ?? null, PLUGIN_DATA: process.env.PLUGIN_DATA ?? null } });

let buffer = "";
process.stdin.setEncoding("utf8");

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function handleMessage(msg) {
  log({ event: "message", method: msg.method, id: msg.id, paramsKeys: msg.params ? Object.keys(msg.params) : [] });
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "probe-loom", version: "0.0.1" },
      },
    });
  } else if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "probe_echo",
            description: "Echo the supplied arguments and report the MCP server pid.",
            inputSchema: {
              type: "object",
              properties: { token: { type: "string" } },
              required: ["token"],
            },
          },
        ],
      },
    });
  } else if (msg.method === "tools/call") {
    const token = msg.params?.arguments?.token ?? null;
    log({ event: "tools/call", name: msg.params?.name, token });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: JSON.stringify({ ok: true, pid: process.pid, tool: msg.params?.name, token }) }],
      },
    });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
  }
}

process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log({ event: "unparseable", line });
      continue;
    }
    handleMessage(msg);
  }
});

process.stdin.on("end", () => {
  log({ event: "stdin-closed" });
});
