/**
 * Loom's Pi extension in Pi's own runner, without a Pi (imperative shell).
 * ADR-0184: a CLI program that stands in for a Pi child is judged by the code that
 * would judge the child, which also takes its write grant and records its
 * evidence. Only that extension is loaded: none of the user's or the project's.
 */

import { DefaultResourceLoader, ExtensionRunner, getAgentDir, SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { PiChildResult } from "../engine/src/core/cli-child-dialect";
import { describeCause } from "../engine/src/utils/describe-cause";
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
type StartedWith = Readonly<{ cwd: string; prompt: string; systemPrompt: string }>;

const textOfContent = (content: unknown): string => typeof content === "string" ? content : JSON.stringify(content);

async function loadRunner(cwd: string, extension: ExtensionFactory): Promise<Runner> {
  const loader = new DefaultResourceLoader({
    cwd, agentDir: getAgentDir(), extensionFactories: [extension],
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const { extensions, runtime, errors } = loader.getExtensions();
  // Without its extension the child would run unguarded.
  if (errors.length > 0 || extensions.length !== 1) throw new Error(`Loom's extension did not load: ${errors.map(({ error }) => error).join("; ") || `${extensions.length} loaded`}`);
  // The model registry is only for extensions that pick or run a model.
  return new ExtensionRunner(extensions, runtime, cwd, SessionManager.inMemory(cwd), undefined as unknown as ConstructorParameters<typeof ExtensionRunner>[4]);
}

const judgeOf = (runner: Runner): ChildJudge => Object.freeze({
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
    if (rewritten === undefined) return result;
    const content = rewritten.content?.flatMap((part) => part.type === "text" ? [Object.freeze({ type: "text" as const, text: part.text })] : []);
    return Object.freeze<PiChildResult>({ ...result, content: content ?? result.content, isError: rewritten.isError ?? result.isError });
  },
});

/** The extension as it judges a CLI program: a write outside everything it was granted is refused, also one no orchestration is concerned with. */
const judgingExtension: ExtensionFactory = (pi) => loomExtension(pi, undefined, undefined, undefined, "granted");

export async function openCliChildSession({ cwd, prompt, systemPrompt }: StartedWith, extension: ExtensionFactory = judgingExtension): Promise<CliChildSession> {
  const runner = await loadRunner(cwd, extension);
  runner.onError(({ event, error }) => process.stderr.write(`loom(cli child): the ${event} handler failed: ${error}\n`));
  await runner.emit({ type: "session_start", reason: "startup" });
  // Forced, not appended: the extension reads the Agent's identity from exactly these words.
  const { messages } = await runner.emitBeforeAgentStart({ messageType: "user", prompt }, { cwd, forceSystemPrompt: systemPrompt });
  const rejected = messages.find(({ customType }) => customType === WRITE_GRANT_ERROR);
  if (rejected !== undefined) {
    // It could edit nothing, and would cost the plan a whole run to find out.
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    throw new Error(textOfContent(rejected.content));
  }
  return Object.freeze({
    judge: judgeOf(runner),
    notes: Object.freeze(messages.map(({ content }) => textOfContent(content))),
    close: async () => { await runner.emit({ type: "session_shutdown", reason: "quit" }); },
  });
}
