/**
 * How an advisory reads as text (ADR-0131): where it points, and a deferral
 * routed to a Task with its source and reason. The reviewer packet's
 * decided-advisories section, the implementation brief and the completion
 * export all render these lines, so each reads an advisory the same way. Pure.
 */

import type { InboundDeferral } from "./advisory-disposition";

/** Where an advisory Finding points: `file:line`, its file, or that it names none. */
export function advisoryPlace(file: string | null, line: number | null): string {
  if (file === null) return "no file named";
  return line === null ? file : `${file}:${line}`;
}

/** One deferral routed to a Task, as its brief and its reviewers read it: where it came from, and why. */
export function routedDeferralLine(inbound: InboundDeferral): string {
  const { identity, deferral } = inbound;
  const source = inbound.kind === "finding"
    ? `${inbound.deferral.advisory.taskId}, ${advisoryPlace(inbound.finding.file, inbound.finding.line)}: ${inbound.finding.claim}`
    : `Wave ${deferral.wave}'s spec-check: ${inbound.deferral.advisory.claim}`;
  return `- ${identity} (deferred in Wave ${deferral.wave}) from ${source}\n  Deferred because: ${deferral.reason}`;
}
