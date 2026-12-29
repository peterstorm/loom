/**
 * The start of an agent run in each form Pi's runner has had. One fake per
 * form, each reading its arguments as that release did, and the installed Pi.
 */

import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { startAgentRun, type AgentStart, type StartRunner } from "../../../pi/agent-start-call";
import { openCliChildSession } from "../../../pi/cli-child-session";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

/** What a handler is given; a run an extension's message starts carries no prompt. */
type StartEvent = Readonly<{ prompt?: unknown; systemPrompt?: unknown }>;
type Handler = (event: StartEvent) => unknown;
type Options = Readonly<{ forceSystemPrompt?: string }>;

const START: AgentStart = { cwd: "/work", prompt: "Task: T1", systemPrompt: "You are the child." };
const NOTE = { customType: "note", content: "hello", display: false };

/** A 0.86.0 or later runner reads its options at once, and throws without them. */
const forced = (options: Options): string | undefined => options.forceSystemPrompt;

const messagesOf = async (handlers: readonly Handler[], event: StartEvent): Promise<readonly unknown[]> => {
  const answers = await Promise.all(handlers.map((handler) => handler(event)));
  return answers.flatMap((answer) => answer === undefined ? [] : [(answer as Readonly<{ message: unknown }>).message]);
};

/** How each release turned the arguments of `emitBeforeAgentStart` into the event and its result. */
const RELEASES: Readonly<Record<string, (handlers: readonly Handler[]) => StartRunner["emitBeforeAgentStart"]>> = {
  "0.84.2": (handlers) => async (prompt: unknown, _images: unknown, systemPrompt: unknown) => {
    const messages = await messagesOf(handlers, { prompt, systemPrompt });
    return messages.length === 0 ? undefined : { messages, systemPrompt: undefined };
  },
  "1.1.0": (handlers) => async (prompt: unknown, _images: unknown, options: Options) =>
    ({ messages: await messagesOf(handlers, { prompt, systemPrompt: forced(options) }), systemPromptOptions: options }),
  "1.10.0": (handlers) => async (trigger: Readonly<{ messageType: string; prompt: string }>, options: Options) =>
    ({ messages: await messagesOf(handlers, { ...trigger, systemPrompt: forced(options) }), systemPromptOptions: options }),
};

/** Load an extension into a runner of `release`. */
const loaderOf = (release: string) => async (extension: ExtensionFactory): Promise<StartRunner> => {
  const handlers: Handler[] = [];
  await extension({ on: (_event: string, handler: Handler) => { handlers.push(handler); } } as unknown as ExtensionAPI);
  const emit = RELEASES[release];
  if (emit === undefined) throw new Error(`no fake for ${release}`);
  return { emitBeforeAgentStart: emit(handlers) };
};

const temp = canonicalTempDir("loom-agent-start-");
afterAll(() => rmSync(temp, { recursive: true, force: true }));

describe.each(Object.keys(RELEASES))("startAgentRun on Pi %s", (release) => {
  const started = async (answer: unknown) => {
    const seen: StartEvent[] = [];
    const load = loaderOf(release);
    const runner = await load((pi) => { pi.on("before_agent_start", (event) => { seen.push(event); return answer as undefined; }); });
    return { messages: await startAgentRun(runner, load, START), seen };
  };

  it("hands the extension the prompt and the system prompt, once, and returns its messages", async () => {
    const { messages, seen } = await started({ message: NOTE });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ prompt: START.prompt, systemPrompt: START.systemPrompt });
    expect(messages).toEqual([{ customType: NOTE.customType, content: NOTE.content }]);
  });

  it("returns no messages when the extension had nothing to say", async () => {
    expect((await started(undefined)).messages).toEqual([]);
  });
});

describe("startAgentRun", () => {
  it("refuses a Pi that takes none of the forms, before the extension hears of a run", async () => {
    let asked = 0;
    const deaf: StartRunner = { emitBeforeAgentStart: async () => { asked += 1; return undefined; } };
    await expect(startAgentRun(deaf, async () => ({ emitBeforeAgentStart: async () => undefined }), START))
      .rejects.toThrow("this Pi starts an agent run in a form Loom does not know");
    expect(asked).toBe(0);
  });

  it("opens a session in the installed Pi with the prompt, the system prompt and the notes", async () => {
    const seen: unknown[] = [];
    const session = await openCliChildSession({ ...START, cwd: temp }, (pi) => {
      pi.on("before_agent_start", (event) => { seen.push(event); return { message: NOTE }; });
    });
    await session.close();
    expect(seen).toEqual([expect.objectContaining({ prompt: START.prompt, systemPrompt: START.systemPrompt })]);
    expect(session.notes).toEqual([NOTE.content]);
  });
});
