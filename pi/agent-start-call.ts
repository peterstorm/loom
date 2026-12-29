/**
 * The start of an agent run in Pi's own runner, whichever Pi was resolved.
 *
 * `emitBeforeAgentStart` has had three forms: `CALL_FORMS` names the releases
 * of each. A wrong form does not fail. The extension then hears of a run
 * without its prompt or system prompt, and so without the child's identity and
 * write grant.
 *
 * The form is found by asking: a second runner of the same class, holding
 * only a listener, is called in each form until the listener hears the prompt
 * and the system prompt. The version Pi exports does not answer this, because
 * an environment variable can make Pi read it from another package than the
 * resolved runner's, and no method of the runner came or went with the last
 * change of form.
 */

import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../engine/src/core/plain-record";

/** The one run a child starts with. */
export type AgentStart = Readonly<{ cwd: string; prompt: string; systemPrompt: string }>;

/** A Pi runner, as far as every release agrees on it: what the call takes is what differs. */
export type StartRunner = Readonly<{ emitBeforeAgentStart: (...args: never[]) => Promise<unknown> }>;

/** A message the extension puts in front of the child's first turn. */
export type StartMessage = Readonly<{ customType: unknown; content: unknown }>;

type CallForm = (start: AgentStart) => readonly unknown[];

// The system prompt is forced, not appended: the extension reads the Agent's identity from exactly these words.
const CALL_FORMS: readonly CallForm[] = Object.freeze([
  // From 1.2.0.
  ({ cwd, prompt, systemPrompt }: AgentStart) => [{ messageType: "user", prompt }, { cwd, forceSystemPrompt: systemPrompt }],
  // 0.86.0 to 1.1.0.
  ({ cwd, prompt, systemPrompt }: AgentStart) => [prompt, undefined, { cwd, forceSystemPrompt: systemPrompt }],
  // Before 0.86.0.
  ({ cwd, prompt, systemPrompt }: AgentStart) => [prompt, undefined, systemPrompt, { cwd }],
]);

const call = async (runner: StartRunner, args: readonly unknown[]): Promise<unknown> =>
  Reflect.apply(runner.emitBeforeAgentStart, runner, args);

/** The form under which a handler of this Pi hears `start`. */
async function callFormOf(load: (extension: ExtensionFactory) => Promise<StartRunner>, start: AgentStart): Promise<CallForm> {
  const heard: unknown[] = [];
  const listener = await load((pi) => {
    pi.on("before_agent_start", (event) => { if (event.messageType !== "custom") heard.push(event.prompt, event.systemPrompt); });
  });
  for (const form of CALL_FORMS) {
    heard.length = 0;
    // A form this Pi does not take may also throw, which says no more than hearing the wrong words.
    await call(listener, form(start)).catch(() => undefined);
    if (heard[0] === start.prompt && heard[1] === start.systemPrompt) return form;
  }
  throw new Error("this Pi starts an agent run in a form Loom does not know, so the child would run without its identity and write grant");
}

/** Pi before 0.86.0 returns nothing when no handler had anything to say. */
const messagesOf = (started: unknown): readonly StartMessage[] =>
  isRecord(started) && Array.isArray(started.messages)
    ? started.messages.filter(isRecord).map(({ customType, content }) => Object.freeze({ customType, content }))
    : [];

/** Start the run in `runner`; `load` puts an extension into a runner of the same Pi. Its extension hears of it exactly once. */
export async function startAgentRun(
  runner: StartRunner,
  load: (extension: ExtensionFactory) => Promise<StartRunner>,
  start: AgentStart,
): Promise<readonly StartMessage[]> {
  const form = await callFormOf(load, start);
  return messagesOf(await call(runner, form(start)));
}
