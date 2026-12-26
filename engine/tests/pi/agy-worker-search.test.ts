/** The search server of an agy worker, by its functions and as the process agy starts. */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGY_WORKER_LIST_TOOL, AGY_WORKER_MCP_SERVER, AGY_WORKER_PLUGIN_NAME, AGY_WORKER_SEARCH_TOOL } from "../../src/core/agy-worker-receipt";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { committedRepository, git } from "../fixtures/git-repository";

const SERVER = fileURLToPath(new URL("../../../pi/agy-worker-search.mjs", import.meta.url));
type Look = (root: string, args: Readonly<Record<string, string>>, limits: Readonly<{ files: number; fileBytes: number }>) => string;
// The server is plain JavaScript that agy runs with node, so it carries no types.
type RunCall = (call: Readonly<{ root: string; name: string; args: Readonly<Record<string, unknown>> }>, deadlineMs?: number) => Promise<Readonly<{ text: string; isError: boolean }>>;
const { listFiles, runCall, search }: Readonly<{ listFiles: Look; runCall: RunCall; search: Look }> = await import(SERVER);
let root: string;
let outside: string;

const put = (base: string, path: string, content: string): void => {
  mkdirSync(dirname(join(base, path)), { recursive: true });
  writeFileSync(join(base, path), content);
};

beforeEach(() => {
  root = canonicalTempDir("loom-agy-search-");
  outside = canonicalTempDir("loom-agy-outside-");
  put(root, "src/a.ts", "const one = 1;\nexport const Limit = 9;\n");
  put(root, "src/deep/b.tsx", "limit\n");
  put(root, "README.md", "the limit\n");
  put(root, "blob.bin", "limit\0");
  put(root, ".git/config", "limit\n");
  put(root, "node_modules/x/index.ts", "limit\n");
  put(outside, "secret.ts", "limit secret\n");
  symlinkSync(join(outside, "secret.ts"), join(root, "src", "link.ts"));
  symlinkSync(outside, join(root, "linked"));
});
afterEach(() => [root, outside].forEach((dir) => rmSync(dir, { recursive: true, force: true })));

type Reply = Readonly<{ id: number; result?: { content?: { text: string }[]; isError?: boolean; tools?: { name: string }[] }; error?: { code: number } }>;

/** Start the server as agy does, send it the messages, and read its replies. */
const talk = (...messages: readonly Record<string, unknown>[]): readonly Reply[] => {
  const { stdout, status, stderr } = spawnSync("node", [SERVER, root], {
    input: messages.map((message, id) => JSON.stringify({ jsonrpc: "2.0", id, ...message })).join("\n") + "\n", encoding: "utf8",
  });
  if (status !== 0) throw new Error(stderr);
  return stdout.trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Reply);
};
const call = (name: string, args: Record<string, unknown>) => {
  const [reply] = talk({ method: "tools/call", params: { name, arguments: args } });
  return { text: reply?.result?.content?.[0]?.text ?? "", isError: reply?.result?.isError === true };
};
const listed = (args: Record<string, unknown>): readonly string[] => call("list_files", args).text.split("\n").map((path) => path.replace(`${root}/`, ""));

describe("the search server", () => {
  it("speaks the protocol agy uses, and offers the two tools the worker is allowed", () => {
    const [hello, tools, unknown, ...rest] = talk(
      { method: "initialize", params: { protocolVersion: "2025-11-25" } }, { method: "tools/list" }, { method: "server/discover" },
      { id: undefined, method: "notifications/initialized" });
    expect(hello?.result).toMatchObject({ protocolVersion: "2025-11-25", capabilities: { tools: {} } });
    expect(tools?.result?.tools?.map(({ name }) => `mcp_${AGY_WORKER_PLUGIN_NAME}_${AGY_WORKER_MCP_SERVER}_${name}`)).toEqual([AGY_WORKER_SEARCH_TOOL, AGY_WORKER_LIST_TOOL]);
    expect(unknown?.error?.code).toBe(-32601);
    expect(rest).toEqual([]);
  });

  it("finds lines by pattern, without git's, packages', binary and linked files", () => {
    expect(call("search", { pattern: "limit" }).text.split("\n")).toEqual([`${root}/README.md:1: the limit`, `${root}/src/deep/b.tsx:1: limit`]);
    expect(call("search", { pattern: "^export .*limit", ignore_case: true, path: "src" }).text).toBe(`${root}/src/a.ts:2: export const Limit = 9;`);
    expect(call("search", { pattern: "absent" }).text).toBe("No matches.");
  });

  it.each([
    [{}, ["README.md", "blob.bin", "src/a.ts", "src/deep/b.tsx"]],
    [{ glob: "*.ts" }, ["src/a.ts"]],
    [{ glob: "**/*.{ts,tsx}" }, ["src/a.ts", "src/deep/b.tsx"]],
    [{ glob: "src/*" }, ["src/a.ts"]],
    [{ glob: "src/**" }, ["src/a.ts", "src/deep/b.tsx"]],
    [{ glob: "?.ts" }, ["src/a.ts"]],
    [{ path: "src/deep" }, ["src/deep/b.tsx"]],
    [{ path: "README.md" }, ["README.md"]],
    [{ glob: "a+b" }, ["No files."]],
  ])("lists files for %j", (args, expected) => {
    expect(listed(args)).toEqual(expected);
  });

  it("leaves out what git ignores and other checkouts, unless asked for by name, and shows a new file git does not know yet", () => {
    const repo = join(root, "repo");
    mkdirSync(repo);
    committedRepository(repo, { ".gitignore": "out/\n*.log\n", "src/a.ts": "limit\n" });
    put(repo, "kept.log", "limit\n");
    git(repo, ["add", "-f", "kept.log"]);
    git(repo, ["worktree", "add", "-q", "--detach", ".pi/worktrees/agent-1"]);
    for (const path of ["out/a.ts", "src/b.log", "src/new.ts"]) put(repo, path, "limit\n");
    const found = (args: object) => search(repo, { pattern: "limit", ...args }, { files: 50, fileBytes: 50 }).split("\n").map((line) => line.replace(`${repo}/`, "").split(":")[0]);
    expect(found({})).toEqual(["kept.log", "src/a.ts", "src/new.ts"]);
    expect(found({ path: "out" })).toEqual(["out/a.ts"]);
    expect(found({ path: ".pi/worktrees/agent-1" })).toEqual([".pi/worktrees/agent-1/src/a.ts"]);
    expect(found({ path: "src/b.log" })).toEqual(["src/b.log"]);
  });

  it("asks a repository within the repository what that one ignores", () => {
    const repo = join(root, "repo");
    mkdirSync(join(repo, "module"), { recursive: true });
    committedRepository(repo, { "src/a.ts": "limit\n" });
    committedRepository(join(repo, "module"), { ".gitignore": "out/\n", "m.ts": "limit\n" });
    put(repo, "module/out/built.ts", "limit\n");
    expect(listFiles(repo, { glob: "*.ts" }, { files: 50, fileBytes: 50 }).split("\n")).toEqual([join(repo, "module/m.ts"), join(repo, "src/a.ts")]);
  });

  it("says so when git cannot tell what it ignores", () => {
    const repo = join(root, "repo");
    mkdirSync(repo);
    committedRepository(repo, { ".gitignore": "out/\n", "src/a.ts": "limit\n" });
    writeFileSync(join(repo, ".git/config"), "[broken\n");
    expect(listFiles(repo, { glob: "*.ts" }, { files: 50, fileBytes: 50 }).split("\n")).toEqual([join(repo, "src/a.ts"), "(git could not say what it ignores here, so such files are among these)"]);
  });

  it("refuses to look outside its folder, by path or by link", () => {
    for (const path of ["..", "/etc", outside, "linked", "src/link.ts"]) {
      expect(call("list_files", { path })).toEqual({ text: `${path} is outside the worktree`, isError: true });
    }
  });

  it("answers a wrong call instead of ending", () => {
    for (const [name, args] of [["search", {}], ["search", { pattern: "(" }], ["list_files", { path: "gone" }], ["toString", {}]] as const) {
      expect(call(name, args).isError).toBe(true);
    }
  });

  it("stops a pattern that would never end, and answers the next call", async () => {
    put(root, "long.txt", `${"a".repeat(60)}!\n`);
    const began = Date.now();
    const slow = await runCall({ root, name: "search", args: { pattern: "^(a+)+$", path: "long.txt" } }, 500);
    expect(slow).toEqual({ text: "search took longer than 0.5 seconds and was stopped; give a simpler pattern or a narrower path", isError: true });
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(await runCall({ root, name: "search", args: { pattern: "the limit" } })).toEqual({ text: `${root}/README.md:1: the limit`, isError: false });
  });

  it("answers calls sent together, each under its own id", () => {
    const calls = ["the limit", "absent"].map((pattern) => ({ method: "tools/call", params: { name: "search", arguments: { pattern } } }));
    const text = new Map(talk(...calls).map(({ id, result }) => [id, result?.content?.[0]?.text]));
    expect([text.get(0), text.get(1)]).toEqual([`${root}/README.md:1: the limit`, "No matches."]);
  });

  it("tells the model what it leaves out", () => {
    const [tools] = talk({ method: "tools/list" });
    for (const tool of tools?.result?.tools ?? []) expect((tool as { description?: string }).description).toContain(".git and node_modules are left out");
  });

  it("bounds what it returns", () => {
    put(root, "many.txt", "hit\n".repeat(500));
    const lines = call("search", { pattern: "hit" }).text.split("\n");
    expect(lines).toHaveLength(201);
    expect(lines.at(-1)).toContain("more matches");
  });

  it("says what it did not look at, so that nothing found is not taken for nothing there", () => {
    put(root, "large.txt", `limit${"x".repeat(100)}`);
    expect(search(root, { pattern: "secret" }, { files: 2, fileBytes: 50 }).split("\n")).toEqual(["No matches.", "(only the first 2 files were looked at; give a narrower path)"]);
    expect(search(root, { pattern: "limitx" }, { files: 50, fileBytes: 50 }).split("\n")).toEqual(["No matches.", "(1 files over 50 bytes were not searched; read them instead)"]);
    expect(listFiles(root, { glob: "*.none" }, { files: 2, fileBytes: 50 })).toContain("No files.\n(only the first 2 files");
    expect(listFiles(root, {}, { files: 5, fileBytes: 50 }).split("\n")).toHaveLength(5);
  });

  it("does not show the worker's own brief and task as files of the repository", () => {
    put(root, ".loom-brief-aa/contexts/x.json", "limit");
    put(root, ".loom-task-aa.md", "limit");
    expect(listed({})).toEqual(["README.md", "blob.bin", "src/a.ts", "src/deep/b.tsx"]);
    expect(listed({ path: ".loom-brief-aa" })).toEqual([".loom-brief-aa/contexts/x.json"]);
  });
});
