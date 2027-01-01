/**
 * Loom's Pi extension in Pi's own runner, without a Pi (imperative shell).
 * ADR-0184: a CLI program that stands in for a Pi child is judged by the code that
 * would judge the child, which also takes its write grant and records its
 * evidence. Only that extension is loaded: none of the user's or the project's.
 */

import { DefaultResourceLoader, ExtensionRunner, getAgentDir, SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { LET_GO, type EndVerdict, type PiChildResult } from "../engine/src/core/cli-child-dialect";
import type { PiChildMessage } from "../engine/src/core/cli-child-record";
import { describeCause } from "../engine/src/utils/describe-cause";
import { startAgentRun, type AgentStart } from "./agent-start-call";
import { CHILD_HOLD_MESSAGE } from "./child-stop-record";
import type { ChildJudge } from "./cli-child-bridge";
import { WRITE_GRANT_ERROR } from "./child-write-grant";
import loomExtension from "./extension";

export type CliChildSession = Readonly<{
  judge: ChildJudge;
  /** What the extension tells the child before its first turn. */
  notes: readonly string[];
  close: () => Promise<void>;
}>;

type Runner = ExtensionRunner;

const textOfContent = (content: unknown): string => typeof content === "string" ? content : JSON.stringify(content);

async function loadRunner(cwd: string, extension: ExtensionFactory, history = SessionManager.inMemory(cwd)): Promise<Runner> {
  const loader = new DefaultResourceLoader({
    cwd, agentDir: getAgentDir(), extensionFactories: [extension],
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const { extensions, runtime, errors } = loader.getExtensions();
  // Without its extension the child would run unguarded.
  if (errors.length > 0 || extensions.length !== 1) throw new Error(`Loom's extension did not load: ${errors.map(({ error }) => error).join("; ") || `${extensions.length} loaded`}`);
  // The model registry is only for extensions that pick or run a model.
  return new ExtensionRunner(extensions, runtime, cwd, history, undefined as unknown as ConstructorParameters<typeof ExtensionRunner>[4]);
}

/** An empty stand-in for what Pi would send its model next: the runner has to be given one, and Loom's extension never reads it. */
const NO_PREVIEW: Awaited<ReturnType<Parameters<Runner["emitBoundary"]>[1]>> = Object.freeze({ contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true });

/**
 * Whether the child may end, asked of the extension as Pi asks it at the end of a run (`agent_before_settle`,
 * ADR-0216): so the one judge of a Pi child's end also has this one's counts and its word for the parent.
 */
async function mayEnd(runner: Runner): Promise<EndVerdict> {
  if (typeof runner.emitBoundary !== "function") {
    process.stderr.write("loom(cli child): this child ends without a check of its own, since Pi is older than 0.87.0\n");
    return LET_GO;
  }
  const { entries, continue: goesOn } = await runner.emitBoundary({ type: "agent_before_settle", outcome: "completed" }, () => NO_PREVIEW);
  const [message] = entries.flatMap((entry) => entry.type === "custom_message" && entry.customType === CHILD_HOLD_MESSAGE ? [textOfContent(entry.content)] : []);
  return goesOn && message !== undefined ? Object.freeze({ kind: "hold", message }) : LET_GO;
}

/**
 * Brings `history` up to the messages it is given, for a session that only takes more: a
 * call's result comes behind it when it was not known the time before. No two messages
 * are alike, since each names its call.
 */
function sessionOver(history: SessionManager): (messages: readonly PiChildMessage[]) => void {
  const held = new Set<string>();
  return (messages) => {
    for (const message of messages) {
      const text = JSON.stringify(message);
      if (held.has(text)) continue;
      held.add(text);
      history.appendMessage(message as unknown as Parameters<SessionManager["appendMessage"]>[0]);
    }
  };
}

/** `holds` fills the session the extension reads when it judges the end; nothing reads it before. */
const judgeOf = (runner: Runner, holds: (messages: readonly PiChildMessage[]) => void): ChildJudge => Object.freeze({
  mayEnd: (calls) => {
    holds(calls);
    return mayEnd(runner);
  },
  before: async (call) => {
    try {
      const said = await runner.emitToolCall({ ...call, input: { ...call.input } });
      return said?.block === true ? said.reason ?? "Loom refused this call" : null;
    } catch (cause) {
      return `Loom's guard crashed: ${describeCause(cause)}`;
    }
  },
  after: async (result) => {
    const rewritten = await runner.emitToolResult({ ...result, input: { ...result.input }, content: result.content.map((part) => ({ ...part })) } as Parameters<Runner["emitToolResult"]>[0]);
    const content = rewritten?.content?.flatMap((part) => part.type === "text" ? [Object.freeze({ type: "text" as const, text: part.text })] : []);
    return Object.freeze<PiChildResult>({ ...result, content: content ?? result.content, isError: rewritten?.isError ?? result.isError });
  },
});

/** The extension as it judges a CLI program: a write outside everything it was granted is refused, also one no orchestration is concerned with. */
const judgingExtension: ExtensionFactory = (pi) => loomExtension(pi, undefined, undefined, undefined, "granted");

export async function openCliChildSession({ cwd, prompt, systemPrompt }: AgentStart, extension: ExtensionFactory = judgingExtension): Promise<CliChildSession> {
  const history = SessionManager.inMemory(cwd);
  const runner = await loadRunner(cwd, extension, history);
  runner.onError(({ event, error }) => process.stderr.write(`loom(cli child): the ${event} handler failed: ${error}\n`));
  await runner.emit({ type: "session_start", reason: "startup" });
  const messages = await startAgentRun(runner, (listener) => loadRunner(cwd, listener), { cwd, prompt, systemPrompt });
  const rejected = messages.find(({ customType }) => customType === WRITE_GRANT_ERROR);
  if (rejected !== undefined) {
    // It could edit nothing, and would cost the plan a whole run to find out.
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    throw new Error(textOfContent(rejected.content));
  }
  return Object.freeze({
    judge: judgeOf(runner, sessionOver(history)),
    notes: Object.freeze(messages.map(({ content }) => textOfContent(content))),
    close: async () => { await runner.emit({ type: "session_shutdown", reason: "quit" }); },
  });
}
