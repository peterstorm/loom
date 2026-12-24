/**
 * What a Pi child receives for a request the façade printed (loom#258).
 *
 * Under a Pi parent the façade prints a licensed review request as its marker,
 * `LOOM_REVIEW_REQUEST: <id>`, and Pi's spawn preparation expands it to the
 * issued text before any gate. A suite that inspects an issued request's text
 * after a Pi-parented façade call reads it here: the printed task unchanged
 * when it is not a marker, else the text Pi's own expansion
 * (`expandPiReviewRequest`) recomposes, resolving the run exactly as Pi does:
 * through the explicit run, else this session's run bindings. A printed
 * marker must name exactly its own request, and must expand; anything else
 * fails the suite.
 *
 * Pi runs its extension in its own process with `PI_CODING_AGENT=true` (Pi's
 * CLI sets it at startup), and the issued text's route depends on that
 * announcement and the Pi agent directory, so the expansion runs in the
 * fixture Pi session whose environment the CLI child ran under
 * (`fixturePiEnvironment`): `freshPiSession` enters it, `currentPiSession` is
 * for a caller already inside it (the session scope does not nest).
 *
 * Expand before the request is spawned or captured: like Pi, the expansion
 * refuses a request whose attempt is already live, captured or rejected.
 */
import { expect } from "vitest";
import { expandPiReviewRequest } from "../../../pi/review-run-authority";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { isRecord } from "../../src/core/plain-record";
import { parseReviewRequestMarker, renderReviewRequestMarker } from "../../src/core/review-request-marker";
import { describeReviewRequestRefusal } from "../../src/handlers/helpers/programs";
import { withFixturePiSession } from "./pi-session";

/** A request as the façade prints it in a `spawn-batch`. */
export type PrintedRequest = Readonly<{ authority: AgentRequestAuthority; task: string }>;

/** A façade action as printed; only a `spawn-batch` carries requests. */
export type PrintedAction = Readonly<{ kind: string; requests?: readonly PrintedRequest[] }>;

/** A printed `spawn-batch`. */
export type PrintedSpawnBatch = Readonly<{ kind: "spawn-batch"; requests: readonly PrintedRequest[] }>;

/** The Pi process environment an expansion runs in. */
export type PiSession = <T>(operation: () => Promise<T>) => Promise<T>;

/** The fixture Pi session of `repository`, entered for the expansion. */
export const freshPiSession = (repository: string): PiSession => (operation) => withFixturePiSession(repository, operation);

/** The fixture Pi session the caller is already inside. */
export const currentPiSession: PiSession = (operation) => operation();

/** `requests` as Pi dispatches them in `session`. */
export function piDispatchedRequests<R extends PrintedRequest>(session: PiSession, requests: readonly R[]): Promise<readonly R[]> {
  return session(async () => {
    const sessionId = process.env.PI_SESSION_ID;
    if (sessionId === undefined) throw new Error("the fixture Pi session announces no PI_SESSION_ID");
    const dispatched: R[] = [];
    for (const request of requests) {
      const { authority, task } = request;
      if (parseReviewRequestMarker(task).kind === "none") {
        dispatched.push(request);
        continue;
      }
      expect(task, `the façade printed request ${authority.requestId} as another request's marker`)
        .toBe(renderReviewRequestMarker(authority.requestId));
      const expansion = await expandPiReviewRequest(sessionId, task, authority.role);
      if (expansion.kind === "refused") throw new Error(describeReviewRequestRefusal(expansion.refusal));
      if (expansion.kind === "none") throw new Error(`printed marker ${task} parsed as no marker`);
      dispatched.push(Object.freeze({ ...request, task: expansion.task }));
    }
    return Object.freeze(dispatched);
  });
}

/** The action a Pi-parented façade child printed to `stdout`, its requests
 *  (when it has any) as Pi dispatches them in `session`. */
export async function piDispatchedAction(session: PiSession, stdout: string): Promise<PrintedAction> {
  const printed = parsePrintedAction(JSON.parse(stdout));
  if (printed.requests === undefined) return printed;
  return Object.freeze({ ...printed, requests: await piDispatchedRequests(session, printed.requests) });
}

/** `piDispatchedAction` of an output that must be a `spawn-batch`. */
export async function piDispatchedSpawnBatch(session: PiSession, stdout: string): Promise<PrintedSpawnBatch> {
  const action = await piDispatchedAction(session, stdout);
  if (action.kind !== "spawn-batch" || action.requests === undefined) {
    throw new Error(`the façade printed no spawn batch: ${stdout}`);
  }
  return Object.freeze({ ...action, kind: "spawn-batch", requests: action.requests });
}

/** The façade commands that print an action. */
const ACTION_COMMANDS: ReadonlySet<string> = new Set(["start", "resume", "submit", "restart"]);

/** What a Pi-parented façade CLI child run with `args` printed: an action
 *  (`start`, `resume`, `submit`, `restart`) as `piDispatchedAction` reads it, any other
 *  command's output parsed unchanged. */
export function piDispatchedCliOutput(session: PiSession, args: readonly string[], stdout: string): Promise<unknown> {
  return ACTION_COMMANDS.has(args[0] ?? "") ? piDispatchedAction(session, stdout) : Promise.resolve(JSON.parse(stdout));
}

/** A printed request: its task, and an authority naming the identity the
 *  expansion reads (the façade's own output, so its remaining fields are the
 *  engine's to have written). */
function isPrintedRequest(raw: unknown): raw is PrintedRequest {
  if (!isRecord(raw) || typeof raw.task !== "string" || !isRecord(raw.authority)) return false;
  const { requestId, role, slotId, attempt } = raw.authority;
  return typeof requestId === "string" && typeof role === "string" && typeof slotId === "string" && typeof attempt === "number";
}

/** The printed action, its shape kept: a `kind`, and its requests when it printed any. */
export function parsePrintedAction(raw: unknown): PrintedAction {
  if (!isRecord(raw) || typeof raw.kind !== "string") throw new Error(`the façade printed no action: ${JSON.stringify(raw)}`);
  const { requests } = raw;
  if (requests === undefined) return Object.freeze({ ...raw, kind: raw.kind });
  if (!Array.isArray(requests) || !requests.every(isPrintedRequest)) {
    throw new Error(`the façade printed malformed requests: ${JSON.stringify(requests)}`);
  }
  return Object.freeze({ ...raw, kind: raw.kind, requests });
}
