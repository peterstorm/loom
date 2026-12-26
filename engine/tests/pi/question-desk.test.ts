/** The desk where a CLI program's questions reach the user, asked through the server the program starts. */
import { spawn } from "node:child_process";
import { createServer, request } from "node:http";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openQuestionDesk, questionServer, type DialogsUntil, type QuestionDesk } from "../../../pi/question-desk";
import type { QuestionDialogs } from "../../../pi/user-questions";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

type Reply = Readonly<{ id?: number; method?: string; params?: unknown; result?: Record<string, unknown>; error?: { code: number; message: string } }>;

let dir: string;
let desk: QuestionDesk | null;
let ending: (() => void)[];
beforeEach(() => { dir = canonicalTempDir("loom-question-desk-"); desk = null; ending = []; });
afterEach(async () => {
  ending.forEach((end) => end());
  await desk?.close();
  rmSync(dir, { recursive: true, force: true });
});

const COLOUR = { header: "Colour", question: "Which?", options: [{ label: "Red", description: "warm" }, { label: "Teal", description: "" }], multiSelect: false };
const open = async (dialogs: DialogsUntil): Promise<void> => { desk = await openQuestionDesk(dir, dialogs); };
const picks = (answer: (options: string[]) => string | undefined): DialogsUntil => () => ({ select: async (_title, options) => answer(options), input: async () => "typed" });
const waitUntil = async (holds: () => boolean): Promise<void> => {
  for (let turn = 0; turn < 1_000 && !holds(); turn += 1) await new Promise((next) => setTimeout(next, 10));
  expect(holds()).toBe(true);
};

/** The server as a program starts it, in the folder it works in. */
function program(progressMs?: number) {
  const { command, args } = questionServer(dir, "ask_user", progressMs);
  const server = spawn(command, args, { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
  const replies: Reply[] = [];
  let partial = "";
  server.stdout.on("data", (chunk) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop() ?? "";
    replies.push(...lines.map((line) => JSON.parse(line) as Reply));
  });
  ending.push(() => server.kill());
  const send = (message: object): void => { server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); };
  const answerTo = async (id: number): Promise<Reply> => {
    await waitUntil(() => replies.some((reply) => reply.id === id));
    return replies.find((reply) => reply.id === id)!;
  };
  return {
    server, replies, send, answerTo,
    ask: async (id: number, questions: unknown) => { send({ id, method: "tools/call", params: { name: "ask_user", arguments: { questions } } }); return (await answerTo(id)).result; },
  };
}

const said = (text: string, isError = false) => ({ content: [{ type: "text", text }], isError });

describe("asking the user from a CLI program", () => {
  it("offers one tool, described by the schema its calls are held to", async () => {
    const { send, answerTo } = program();
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });
    send({ id: 3, method: "ping" });
    expect((await answerTo(1)).result).toMatchObject({ protocolVersion: "2025-11-25", capabilities: { tools: {} } });
    expect((await answerTo(2)).result).toMatchObject({ tools: [{ name: "ask_user", description: expect.stringContaining("Ask the user"), inputSchema: { required: ["questions"], properties: { questions: { minItems: 1, maxItems: 4 } } } }] });
    expect((await answerTo(3)).result).toEqual({});
    send({ id: 4, method: "initialize" });
    expect((await answerTo(4)).result).toMatchObject({ protocolVersion: "2025-06-18" });
  });

  it("knows no other tool and no other method, and says so", async () => {
    const { send, answerTo } = program();
    send({ id: 1, method: "tools/call", params: { name: "other" } });
    send({ id: 2, method: "resources/list" });
    send({ id: 3, method: "toString" });
    expect((await answerTo(1)).error).toEqual({ code: -32602, message: "there is no tool other" });
    expect((await answerTo(2)).error).toEqual({ code: -32601, message: "resources/list is not known here" });
    expect((await answerTo(3)).error?.code).toBe(-32601);
  });

  it("gives back what the user answered", async () => {
    await open(picks((options) => options[1]));
    expect(await program().ask(1, [COLOUR, { ...COLOUR, header: "Again" }])).toEqual(said("Colour: Teal\nAgain: Teal"));
  });

  it("shows what each option means, where that is said, and which ones are ticked", async () => {
    const shown: string[][] = [];
    const choices = [0, 0, 1, -1];
    await open(() => ({ select: async (_title, options) => { shown.push(options); return options.at(choices[shown.length - 1]!); }, input: async () => undefined }));
    const rows = (red: string, teal: string) => [`[${red}] 1. Red — warm`, `[${teal}] 2. Teal`, "Type a different answer…", "Done selecting"];
    expect(await program().ask(1, [{ ...COLOUR, multiSelect: true }])).toEqual(said("Colour: Teal"));
    expect(shown).toEqual([rows(" ", " "), rows("x", " "), rows(" ", " "), rows(" ", "x")]);
  });

  it.each([["closes the list", undefined], ["gives a choice that is not in it", "other"]])("counts a multiple choice as cancelled when the dialog %s", async (_what, given) => {
    let asked = 0;
    await open(() => ({ select: async (_title, options) => (asked += 1) === 1 ? given : options.at(-1), input: async () => undefined }));
    expect(await program().ask(1, [{ ...COLOUR, multiSelect: true }])).toEqual(said("Colour: user cancelled"));
  });

  it("reads a call that arrives in pieces, cut inside a letter too", async () => {
    let title = "";
    await open(() => ({ select: async (asked, options) => { title = asked; expect(options[0]).toBe("[ ] 1. Red — warm"); return options[0]; }, input: async () => undefined }));
    const { server, answerTo } = program();
    const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask_user", arguments: { questions: [{ ...COLOUR, question: "Rød?" }] } } })}\n`);
    const cut = bytes.indexOf(0xc3) + 1;
    server.stdin.write(bytes.subarray(0, cut));
    await new Promise((next) => setTimeout(next, 300));
    server.stdin.write(bytes.subarray(cut));
    expect((await answerTo(1)).result).toEqual(said("Colour: Red"));
    expect(title).toBe("Colour: Rød?");
  });

  it("says that the user cancelled, which is an answer", async () => {
    await open(picks(() => undefined));
    expect(await program().ask(1, [COLOUR, COLOUR])).toEqual(said("Colour: user cancelled"));
  });

  it.each([
    ["no questions", undefined, "do not fit the tool's schema"],
    ["a question without options", [{ ...COLOUR, options: [] }], "do not fit the tool's schema"],
    ["two options of one label", [{ ...COLOUR, options: [COLOUR.options[0], COLOUR.options[0]] }], "Colour: option labels must be unique; repeated label \"Red\""],
  ])("opens no dialog for %s, and tells the program why", async (_what, questions, reason) => {
    await open(picks(() => { throw new Error("a dialog was opened"); }));
    expect(await program().ask(1, questions)).toEqual(said(expect.stringContaining(reason) as unknown as string, true));
  });

  it("reports a dialog that fails, and a desk that is not there", async () => {
    await open(() => ({ select: async () => { throw new Error("no display"); }, input: async () => undefined }));
    const { ask } = program();
    expect(await ask(1, [COLOUR])).toEqual(said("The user could not be asked: no display", true));
    await desk!.close();
    desk = null;
    expect(await ask(2, [COLOUR])).toEqual(said(expect.stringContaining("The user could not be asked: ") as unknown as string, true));
  });

  it("asks one call at a time, and counts only the time in which something is asked", async () => {
    const shown: string[] = [];
    const waiting: (() => void)[] = [];
    await open(() => ({ select: (title, options) => new Promise((resolve) => { shown.push(title); waiting.push(() => resolve(options[0])); }), input: async () => undefined }));
    const { ask } = program();
    expect(desk!.waitedMs()).toBe(0);
    const asked = performance.now();
    const one = ask(1, [{ ...COLOUR, header: "One" }]);
    await waitUntil(() => shown.length === 1);
    const [opened, before] = [performance.now(), desk!.waitedMs()];
    expect(before).toBeLessThanOrEqual(opened - asked);
    await new Promise((next) => setTimeout(next, 80));
    expect(desk!.waitedMs() - before).toBeGreaterThanOrEqual(70);
    const two = ask(2, [{ ...COLOUR, header: "Two" }]);
    await new Promise((next) => setTimeout(next, 80));
    expect(shown).toHaveLength(1);
    waiting[0]!();
    await waitUntil(() => shown.length === 2);
    await new Promise((next) => setTimeout(next, 80));
    waiting[1]!();
    expect(await Promise.all([one, two])).toEqual([said("One: Red"), said("Two: Red")]);
    await waitUntil(() => { const now = desk!.waitedMs(); return desk!.waitedMs() === now; });
    const after = desk!.waitedMs();
    // Both, one after the other, and neither twice.
    expect(after - before).toBeGreaterThanOrEqual(150);
    expect(after - before).toBeLessThanOrEqual(performance.now() - opened);
    await new Promise((next) => setTimeout(next, 40));
    expect(desk!.waitedMs()).toBe(after);
  });

  /** Dialogs that stay open until their signal closes them. */
  const held = () => {
    const state = { opened: 0, closed: 0 };
    const dialogs: DialogsUntil = (signal): QuestionDialogs => ({
      select: () => new Promise((resolve) => { state.opened += 1; signal.addEventListener("abort", () => { state.closed += 1; resolve(undefined); }); }),
      input: async () => undefined,
    });
    return { state, dialogs };
  };

  it("closes the dialog when the program cancels its call, says nothing more of it, and asks the next", async () => {
    const { state, dialogs } = held();
    await open(dialogs);
    const { send, replies } = program();
    send({ id: 1, method: "tools/call", params: { name: "ask_user", arguments: { questions: [COLOUR] } } });
    await waitUntil(() => state.opened === 1);
    send({ method: "notifications/cancelled", params: { requestId: 1 } });
    await waitUntil(() => state.closed === 1);
    send({ id: 2, method: "tools/call", params: { name: "ask_user", arguments: { questions: [COLOUR] } } });
    await waitUntil(() => state.opened === 2);
    expect(replies.map(({ id }) => id)).toEqual([]);
  });

  it("says that it still waits, to a program that asked for that, until the answer is there", async () => {
    let choose: (() => void) | undefined;
    await open(() => ({ select: (_title, options) => new Promise((resolve) => { choose = () => resolve(options[0]); }), input: async () => undefined }));
    const { send, replies, answerTo } = program(20);
    const call = (id: number, more: object) => send({ id, method: "tools/call", params: { name: "ask_user", arguments: { questions: [COLOUR] }, ...more } });
    call(1, { _meta: { progressToken: "t" } });
    await waitUntil(() => replies.length >= 3);
    expect(replies.slice(0, 3)).toMatchObject([1, 2, 3].map((progress) => ({ method: "notifications/progress", params: { progressToken: "t", progress, message: "waiting for the user" } })));
    choose!();
    await answerTo(1);
    const said = replies.length;
    choose = undefined;
    call(2, {});
    await waitUntil(() => choose !== undefined);
    await new Promise((next) => setTimeout(next, 80));
    expect(replies.length).toBe(said);
  });

  it("opens no dialog for a call that was cancelled while it waited for its turn", async () => {
    const { state, dialogs } = held();
    await open(dialogs);
    const { send } = program();
    const call = (id: number) => send({ id, method: "tools/call", params: { name: "ask_user", arguments: { questions: [COLOUR] } } });
    call(1);
    await waitUntil(() => state.opened === 1);
    call(2);
    await new Promise((next) => setTimeout(next, 50));
    send({ method: "notifications/cancelled", params: { requestId: 2 } });
    await new Promise((next) => setTimeout(next, 50));
    send({ method: "notifications/cancelled", params: { requestId: 1 } });
    await waitUntil(() => state.closed === 1);
    await new Promise((next) => setTimeout(next, 50));
    expect(state).toEqual({ opened: 1, closed: 1 });
  });

  it("closes the dialog when the program ends, and when the desk closes", async () => {
    const { state, dialogs } = held();
    await open(dialogs);
    for (const [times, end] of [[1, ({ server }: ReturnType<typeof program>) => server.stdin.end()], [2, () => desk!.close()]] as const) {
      const asking = program();
      asking.send({ id: 1, method: "tools/call", params: { name: "ask_user", arguments: { questions: [COLOUR] } } });
      await waitUntil(() => state.opened === times);
      void end(asking);
      await waitUntil(() => state.closed === times);
    }
    desk = null;
  });

  it("closes the dialog on the signal of the run, whether or not the program has gone yet", async () => {
    const { state, dialogs } = held();
    const stop = new AbortController();
    desk = await openQuestionDesk(dir, dialogs, stop.signal);
    program().send({ id: 1, method: "tools/call", params: { name: "ask_user", arguments: { questions: [COLOUR] } } });
    await waitUntil(() => state.opened === 1);
    stop.abort();
    await waitUntil(() => state.closed === 1);
  });

  it("reports an answer that breaks off, as from a session that dies", async () => {
    const broken = createServer((_request, response) => { response.end("{"); });
    await new Promise<void>((resolve) => { broken.listen(join(dir, "ask"), resolve); });
    ending.push(() => broken.close());
    expect(await program().ask(1, [COLOUR])).toEqual(said(expect.stringContaining("The user could not be asked: ") as unknown as string, true));
  });

  it("answers what is no JSON at all", async () => {
    await open(picks((options) => options[0]));
    const text = await new Promise<string>((resolve) => {
      const call = request({ socketPath: join(dir, "ask"), method: "POST" }, async (response) => { let body = ""; for await (const chunk of response) body += chunk; resolve(body); });
      call.end("{");
    });
    expect(JSON.parse(text)).toMatchObject({ isError: true, text: expect.stringContaining("The user could not be asked") });
  });

  it("runs nothing the folder of the program names: bun would load it", async () => {
    writeFileSync(join(dir, "bunfig.toml"), `preload = ["./loaded.ts"]\n`);
    writeFileSync(join(dir, "loaded.ts"), `require("fs").writeFileSync(${JSON.stringify(join(dir, "ran"))}, "")`);
    await open(picks((options) => options[0]));
    expect(await program().ask(1, [COLOUR])).toEqual(said("Colour: Red"));
    expect(() => readFileSync(join(dir, "ran"))).toThrow("ENOENT");
  });
});
