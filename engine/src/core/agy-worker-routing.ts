/**
 * Pure route selection for one headless agy worker.
 *
 * The spawn inputs (tool fields, later maybe a policy document) name an
 * optional model and effort. This module applies the low-tier defaults and
 * validates effort against the levels agy documents; the shell passes the
 * resolved pair to the process launcher.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import type { DomainResult } from "./orchestration-contract";

export const AGY_EFFORT_LEVELS = Object.freeze([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const);
export type AgyEffortLevel = (typeof AGY_EFFORT_LEVELS)[number];

export const DEFAULT_AGY_MODEL = "gemini-4-hydrogen-low";
export const DEFAULT_AGY_EFFORT: AgyEffortLevel = "low";

export type AgyWorkerRoute = Readonly<{
  model: string;
  effort: AgyEffortLevel;
}>;

export type AgyWorkerRouteRequest = Readonly<{
  model?: string | null;
  effort?: string | null;
}>;

export type AgyWorkerRouteError = Readonly<{
  kind: "invalid-effort";
  message: string;
}>;

const isAgyEffortLevel = (value: string): value is AgyEffortLevel =>
  (AGY_EFFORT_LEVELS as readonly string[]).includes(value);

export function resolveAgyWorkerRoute(
  request: AgyWorkerRouteRequest,
): DomainResult<AgyWorkerRoute, AgyWorkerRouteError> {
  const requestedModel = (request.model ?? "").trim();
  const model = requestedModel === "" ? DEFAULT_AGY_MODEL : requestedModel;
  const requestedEffort = (request.effort ?? "").trim();
  let effort: AgyEffortLevel = DEFAULT_AGY_EFFORT;
  if (requestedEffort !== "") {
    if (!isAgyEffortLevel(requestedEffort)) {
      return {
        ok: false,
        error: Object.freeze({
          kind: "invalid-effort" as const,
          message: `effort must be one of ${AGY_EFFORT_LEVELS.join(", ")}, got ${JSON.stringify(requestedEffort)}`,
        }),
      };
    }
    effort = requestedEffort;
  }
  return { ok: true, value: Object.freeze({ model, effort }) };
}
