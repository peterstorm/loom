#!/usr/bin/env node
/**
 * The two search tools of an `agy` that runs no commands, as an MCP server on
 * standard input and output. `agy` 1.6 has none of its own left: it searches by
 * running shell commands. A read-only worker must not do that, nor an Agent whose
 * definition has no Bash.
 *
 * It is copied into the plugin of that `agy`: in the worker's disposable worktree, or
 * outside the project an Agent works in. It reads only below the folder it is started with. Symbolic links are never followed, so a link in
 * the repository cannot lead it out.
 *
 * Each call runs in a thread of its own and has a deadline: the model writes the
 * pattern, and one that backtracks without end would hold the worker, and after
 * it this process, for good.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const MAX_LISTED = 1_000;
const MAX_MATCHES = 200;
const MAX_LINE = 400;
const LIMITS = Object.freeze({ files: 50_000, fileBytes: 2_000_000 });
const CALL_DEADLINE_MS = 20_000;
/** Of one question to git. A call asks two for each repository it walks. */
const GIT_DEADLINE_MS = 5_000;
/** `.git` is a file in a linked worktree. */
const SKIPPED = new Set([".git", "node_modules"]);
/** What Loom itself put beside the repository's files: the worker is given its path and must not take it for one of them. */
const LOOMS_OWN = /^\.loom-(?:brief|task)-/;
/** The plugin this copy was installed with. It is Loom's, not the repository's, so the worker must not find it there. */
const OWN_PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)));

/** `glob` as a pattern over a path with forward slashes; without a slash it is matched against the file's name. */
export function globPattern(glob) {
  let source = "";
  for (let at = 0; at < glob.length; at += 1) {
    const char = glob[at];
    if (glob.startsWith("**/", at)) { source += "(?:.*/)?"; at += 2; }
    else if (glob.startsWith("**", at)) { source += ".*"; at += 1; }
    else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else if (char === "{" && glob.includes("}", at)) {
      const end = glob.indexOf("}", at);
      source += `(?:${glob.slice(at + 1, end).split(",").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, "[^/]*")).join("|")})`;
      at = end;
    } else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(glob.includes("/") ? `^${source}$` : `(?:^|/)${source}$`);
}

/** The path a tool call names, inside `root`; throws for one outside it. */
export function insideRoot(root, path) {
  const target = resolve(root, path === undefined || path === "" ? "." : String(path));
  const real = realpathSync(target);
  const from = relative(root, real);
  if (from === ".." || from.startsWith(`..${sep}`) || isAbsolute(from)) throw new Error(`${path} is outside the worktree`);
  return real;
}

/** The NUL-ended words git prints about `root`: none where there is no repository, and null when it cannot say. */
function gitWords(root, ...args) {
  // A repository can name a program to run as its file monitor.
  const { status, stdout, stderr } = spawnSync("git", ["-c", "core.fsmonitor=false", "-C", root, ...args],
    { encoding: "utf8", maxBuffer: 1e8, timeout: GIT_DEADLINE_MS, env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"] });
  if (status === 0) return stdout.split("\0").filter((word) => word !== "");
  return stderr?.includes("not a git repository") ? [] : null;
}

/** What is below `root` and no part of the project: what git ignores, a folder as a whole, and its other checkouts, where other Agents work. Null when git cannot say. */
function notOfTheProject(root) {
  const checkouts = gitWords(root, "worktree", "list", "--porcelain", "-z");
  const ignored = gitWords(root, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory");
  if (checkouts === null || ignored === null) return null;
  const others = checkouts.flatMap((word) => word.startsWith("worktree ") ? [word.slice("worktree ".length)] : []);
  return [...others, ...ignored].map((path) => resolve(root, path));
}

/** The regular files at or below `start`, in name order and without what is no part of the project, whether there are more than `limit`, and whether git could tell what to leave out. A `start` that is none itself was asked for by name. */
function filesBelow(root, start, limit) {
  if (lstatSync(start).isFile()) return { files: [start], more: false, told: true };
  const foreign = new Set();
  let told = true;
  const leaveOut = (repository) => {
    const paths = notOfTheProject(repository);
    if (paths === null) told = false;
    else for (const path of paths) foreign.add(path);
  };
  leaveOut(root);
  const files = [];
  let more = false;
  const walk = (directory) => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    // A submodule ignores files of its own.
    if (directory !== root && entries.some(({ name }) => name === ".git")) leaveOut(directory);
    for (const entry of entries) {
      if (more) return;
      const path = join(directory, entry.name);
      if (LOOMS_OWN.test(entry.name) || SKIPPED.has(entry.name) || path === OWN_PLUGIN || foreign.has(path)) continue;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) { if (files.length === limit) more = true; else files.push(path); }
    }
  };
  walk(start);
  return { files, more, told };
}

const slashed = (root, path) => relative(root, path).split(sep).join("/");

/** The files the call's `path` and `glob` select, by absolute path, and what the answer must say about where it looked. */
function selected(root, { path, glob }, limit) {
  const { files, more, told } = filesBelow(root, insideRoot(root, path), limit);
  const pattern = glob === undefined || glob === "" ? null : globPattern(String(glob));
  return {
    files: pattern === null ? files : files.filter((file) => pattern.test(slashed(root, file))),
    unseen: [
      ...(more ? [`(only the first ${limit} files were looked at; give a narrower path)`] : []),
      ...(told ? [] : ["(git could not say what it ignores here, so such files are among these)"]),
    ],
  };
}

export function listFiles(root, args, limits = LIMITS) {
  const { files, unseen } = selected(root, args, limits.files);
  const rest = files.length - MAX_LISTED;
  return [
    ...(files.length === 0 ? ["No files."] : files.slice(0, MAX_LISTED)),
    ...(rest > 0 ? [`(${rest} more files; narrow path or glob)`] : []),
    ...unseen,
  ].join("\n");
}

export function search(root, args, limits = LIMITS) {
  if (typeof args.pattern !== "string" || args.pattern === "") throw new Error("pattern must be a regular expression");
  const pattern = new RegExp(args.pattern, args.ignore_case === true ? "iu" : "u");
  const { files, unseen } = selected(root, args, limits.files);
  const matches = [];
  let tooLarge = 0;
  for (const file of files) {
    if (lstatSync(file).size > limits.fileBytes) { tooLarge += 1; continue; }
    const text = readFileSync(file, "utf8");
    if (text.includes("\0")) continue;
    for (const [index, line] of text.split("\n").entries()) {
      if (!pattern.test(line)) continue;
      if (matches.length === MAX_MATCHES) return `${matches.join("\n")}\n(more matches; narrow path, glob or pattern)`;
      matches.push(`${file}:${index + 1}: ${line.slice(0, MAX_LINE)}`);
    }
  }
  return [
    ...(matches.length === 0 ? ["No matches."] : matches),
    ...(tooLarge > 0 ? [`(${tooLarge} files over ${limits.fileBytes} bytes were not searched; read them instead)`] : []),
    ...unseen,
  ].join("\n");
}

const where = {
  path: { type: "string", description: "Folder or file to look in; the whole worktree when left out" },
  glob: { type: "string", description: "Only files that match, for example *.ts or src/**/*.ts" },
};
const TOOLS = {
  search: {
    run: search,
    description: "Search the text of the worktree's files, line by line, with a regular expression. Returns path:line: text. Links, binary files, what git ignores and everything in .git and node_modules are left out.",
    inputSchema: {
      type: "object",
      properties: { pattern: { type: "string", description: "JavaScript regular expression" }, ...where, ignore_case: { type: "boolean" } },
      required: ["pattern"],
    },
  },
  list_files: { run: listFiles, description: "List the worktree's files, by absolute path. Links, what git ignores and everything in .git and node_modules are left out.", inputSchema: { type: "object", properties: where } },
};

/** What one tool call says, and whether that is an error. */
function outcomeOf({ root, name, args }) {
  try {
    return { text: TOOLS[name].run(root, args), isError: false };
  } catch (error) {
    return { text: error instanceof Error ? error.message : String(error), isError: true };
  }
}

/** Run one tool call in a thread, which is ended when it has not answered within `deadlineMs`. */
export function runCall(call, deadlineMs = CALL_DEADLINE_MS) {
  return new Promise((settle) => {
    const thread = new Worker(new URL(import.meta.url), { workerData: { loomCall: call } });
    const finish = (outcome) => {
      clearTimeout(deadline);
      settle(outcome);
      void thread.terminate();
    };
    const tooSlow = `${call.name} took longer than ${deadlineMs / 1000} seconds and was stopped; give a simpler pattern or a narrower path`;
    const deadline = setTimeout(() => finish({ text: tooSlow, isError: true }), deadlineMs);
    thread.once("message", finish);
    thread.once("error", (error) => finish({ text: error.message, isError: true }));
  });
}

/** The answer to one MCP message, or null for a notification. */
async function answer(root, { id, method, params }) {
  if (id === undefined) return null;
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      return reply({ protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "loom", version: "1" } });
    case "ping": return reply({});
    case "tools/list":
      return reply({ tools: Object.entries(TOOLS).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema, annotations: { readOnlyHint: true } })) });
    case "tools/call": {
      const { text, isError } = Object.hasOwn(TOOLS, params?.name)
        ? await runCall({ root, name: params.name, args: params.arguments ?? {} })
        : { text: `Unknown tool ${params?.name}`, isError: true };
      return reply({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
    }
    default: return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } };
  }
}

/** Answers until its input closes; a call still running then ends by its deadline, and the process with it. */
function serve(root) {
  let partial = "";
  process.stdin.setEncoding("utf8").on("data", (chunk) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop();
    for (const line of lines) {
      if (line.trim() === "") continue;
      void answer(root, JSON.parse(line)).then((reply) => {
        if (reply !== null) process.stdout.write(`${JSON.stringify(reply)}\n`);
      });
    }
  });
}

if (!isMainThread && workerData?.loomCall !== undefined) parentPort.postMessage(outcomeOf(workerData.loomCall));
else if (isMainThread && process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) serve(realpathSync(process.argv[2]));
