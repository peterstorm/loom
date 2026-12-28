/**
 * Tells Pi's `subagent` launcher how a child ended that Loom started itself, an
 * interview (ADR-0211). The launcher reads an outage in it as in its own children's
 * ends, and is the only one that writes the book both programs route by. Without the
 * launcher nobody listens, and the outage is not kept.
 */

import type { CliOutage } from "../engine/src/core/cli-backend";
import type { ModelRef } from "../engine/src/core/model-reference";
import type { PiSubagentLaunchEventBus } from "./emission-launch-bridge";

export const CHILD_END_CHANNEL = "subagent:child-ended:v1";

/** The model a child was started on and what it left. Only a CLI backend says itself whether it met an outage. */
export type ChildEnd = ModelRef & Readonly<{ exitCode: number; stderr: string; messages: readonly unknown[]; outage?: CliOutage | null }>;

export const childEndReporter = (events: Pick<PiSubagentLaunchEventBus, "emit"> | undefined) => (end: ChildEnd): void => {
  events?.emit(CHILD_END_CHANNEL, Object.freeze(end));
};
