/**
 * The tool with which `claude` and `agy` ask the user, as an MCP server on
 * standard input and output. It opens no dialog itself: it hands each call to the
 * desk of the Pi session that started the run (`pi/question-desk.ts`), over a
 * socket in the run's own folder, and gives the program what comes back.
 *
 * Plain JavaScript without imports of ours: the program starts it. The tool's name and
 * schema come from the file it is started with, so there is no second copy here.
 */
import { readFileSync } from "node:fs";
import { request } from "node:http";

const [, , socketPath, toolFile] = process.argv;
const tool = JSON.parse(readFileSync(toolFile, "utf8"));
/** A program may give up on a tool that says nothing for long, and the user may take long. */
const PROGRESS_MS = 20_000;

const say = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

/** The questions the user has not answered yet, by the id of their call. */
const open = new Map();

const failed = (reason) => ({ text: `The user could not be asked: ${reason}`, isError: true });

/** What the desk says to one call. Never rejects: a desk that is gone is an answer too. */
const atTheDesk = (id, questions) => new Promise((resolve) => {
  const call = request({ socketPath, path: "/", method: "POST" }, async (response) => {
    try {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch (error) {
      resolve(failed(error.message));
    }
  });
  call.on("error", (error) => resolve(failed(error.message)));
  open.set(id, call);
  call.end(JSON.stringify(questions ?? null));
});

async function ask({ id, params }) {
  const token = params._meta?.progressToken;
  let progress = 0;
  const waiting = token === undefined ? undefined : setInterval(() => {
    say({ method: "notifications/progress", params: { progressToken: token, progress: (progress += 1), message: "waiting for the user" } });
  }, PROGRESS_MS);
  const { text, isError } = await atTheDesk(id, params.arguments);
  clearInterval(waiting);
  // The program that cancelled its call hears no more of it.
  if (open.delete(id)) say({ id, result: { content: [{ type: "text", text }], isError } });
}

const answers = {
  initialize: ({ id, params }) => say({ id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "loom", version: "1" } } }),
  ping: ({ id }) => say({ id, result: {} }),
  "tools/list": ({ id }) => say({ id, result: { tools: [tool] } }),
  "tools/call": (message) => message.params?.name === tool.name
    ? void ask(message)
    : say({ id: message.id, error: { code: -32602, message: `there is no tool ${message.params?.name}` } }),
  "notifications/cancelled": ({ params }) => {
    const call = open.get(params?.requestId);
    open.delete(params?.requestId);
    call?.destroy();
  },
};

let partial = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  const lines = (partial + chunk).split("\n");
  partial = lines.pop();
  for (const line of lines.filter((text) => text.trim() !== "")) {
    const message = JSON.parse(line);
    if (Object.hasOwn(answers, message.method)) answers[message.method](message);
    else if (message.id !== undefined) say({ id: message.id, error: { code: -32601, message: `${message.method} is not known here` } });
  }
}
// The program is gone, so nobody waits for an answer any more.
process.exit(0);
