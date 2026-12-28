/**
 * The slice of Pi's ExtensionAPI the Loom extension registers on, as a plain
 * fake: handlers are kept per event and `emit` runs them in registration
 * order, returning each handler's answer. `piProcess` registers the real
 * extension (`pi/extension.ts`) on one, as one Pi process does at startup.
 */

import registerLoomPiExtension from "../../../pi/extension";

type Handler = (event: Record<string, unknown>, context: Record<string, unknown>) => unknown;

export class FakePi {
  readonly handlers = new Map<string, Handler[]>();

  on(event: string, handler: Handler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }

  readonly commands = new Map<string, { handler: (args: string, context: Record<string, unknown>) => Promise<void> }>();

  registerCommand(name: string, command: { handler: (args: string, context: Record<string, unknown>) => Promise<void> }): void {
    this.commands.set(name, command);
  }

  registerTool(): void {}

  /** Pi gives every handler the session's directory: this process's, unless `context` names another. */
  async emit(event: string, payload: Record<string, unknown>, context: Record<string, unknown>): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const handler of this.handlers.get(event) ?? []) results.push(await handler(payload, { cwd: process.cwd(), ...context }));
    return results;
  }
}

/** One registered Pi extension instance: one Pi process (a parent, or one child). */
export function piProcess(): FakePi {
  const pi = new FakePi();
  registerLoomPiExtension(pi as never);
  return pi;
}
