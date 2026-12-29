/**
 * The review request marker end to end on Pi (loom#258, slice 3): the façade
 * prints a run-issued request as `LOOM_REVIEW_REQUEST: <id>` to an announced
 * Pi parent, the orchestrator spawns the request's role with that one line,
 * and the production Pi extension's `tool_call` guard expands it before any
 * gate, so the child is dispatched with the text the engine issued — never
 * the marker, and never a copy the parent typed.
 *
 * Everything is production but the model: a real standalone review run
 * started by the façade in a committed repository, the real emission seam
 * (`emitRunAction`, publishing the session binding the expansion resolves
 * through), the real route probe against the suite's fake local route, and
 * the real Pi extension with every reviewer's generated definition and the
 * launcher's v2 capability on its event bus.
 */
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { renderReviewRequestMarker, REVIEW_REQUEST_EXPANDING_HARNESSES } from "../../src/core/review-request-marker";
import { MAX_PI_ORCHESTRATION_BATCH_SIZE } from "../../src/core/spawn-admission";
import { STANDALONE_REVIEWER_ROLES } from "../../src/core/standalone-review-scope";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { emitRunAction, type Emission } from "../../src/handlers/helpers/orchestration";
import type { FacadeAction } from "../../src/handlers/helpers/programs/program-result";
import { startStandaloneFacade } from "../../src/handlers/helpers/programs/standalone";
import { createRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { readPiRouteGateFacts, resolveEmissionEnvironment } from "../../src/utils/emission-environment";
import { expectedPiAgentDefinition } from "../../src/utils/render-pi-agent";
import { EMPTY_TREE } from "../fixtures/facade-parent";
import { httpRouteProbe } from "../../src/utils/route-endpoint";
import loomPiExtension from "../../../pi/extension";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { advertiseInstalledLaunchPort, SynchronousEventBus } from "../fixtures/emission-launch-port";
import { fixturePiAgentDirectory } from "../fixtures/fixture-pi-agent-directory";
import { committedRepository } from "../fixtures/git-repository";
import { value } from "../fixtures/parse-result";
import { fixtureSession, withFixturePiSession } from "../fixtures/pi-session";

const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

type Handler = (event: Record<string, unknown>, context: Record<string, unknown>) => unknown;
type SpawnRequest = Readonly<{ authority: AgentRequestAuthority; task: string }>;
type SpawnItem = { agent: string; task: string; cwd: string };

/** A committed repository whose `src/a.ts` the review scopes, with an
 *  uncommitted change so the frozen diff is not empty. */
function reviewedRepository(): string {
  const root = committedRepository(canonicalTempDir("loom-marker-spawn-"), { "src/a.ts": "export const a = 1;\n" }, "fixture baseline");
  roots.push(root);
  mkdirSync(join(root, "runs"));
  writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n");
  return root;
}

/** A Pi agent directory with the suite's fake local route and every reviewer's
 *  generated definition, so the spawn's definition gate sees what sync writes. */
function reviewerAgentDirectory(session: ReturnType<typeof fixtureSession>): string {
  const agentDir = join(session.directory, "pi-agent");
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  for (const file of ["models.json", "model-routing.json"]) copyFileSync(join(fixturePiAgentDirectory(), file), join(agentDir, file));
  for (const role of [...STANDALONE_REVIEWER_ROLES, "review-verifier-agent"]) {
    writeFileSync(join(agentDir, "agents", `${role}.md`), expectedPiAgentDefinition(role, packageRoot));
  }
  return agentDir;
}

/** The production emission of one façade action to this process's announced
 *  Pi parent, printing into `stdout`. */
async function emitToPiParent(handle: RunDirHandle, action: FacadeAction, bindingDir: string): Promise<readonly SpawnRequest[]> {
  const stdout: string[] = [];
  const emission: Emission = {
    environment: resolveEmissionEnvironment({ env: process.env, bindingDir }),
    routeGateFacts: () => readPiRouteGateFacts({ env: process.env, home: homedir() }),
    probe: httpRouteProbe(),
    output: { stdout: (text) => { stdout.push(text); }, stderr: () => {} },
    reviewRequestExpanders: REVIEW_REQUEST_EXPANDING_HARNESSES,
    observeTree: EMPTY_TREE,
  };
  expect(await emitRunAction(handle, action, emission)).toEqual({ kind: "allow" });
  const printed: unknown = JSON.parse(stdout.join(""));
  return (printed as { requests: SpawnRequest[] }).requests;
}

/** The production Pi extension, loaded as the parent of `session`, and a
 *  `subagent` call through its guards; resolves to the guard's verdicts. */
function piParent(repository: string, session: ReturnType<typeof fixtureSession>) {
  const handlers = new Map<string, Handler[]>();
  const events = new SynchronousEventBus();
  advertiseInstalledLaunchPort(events);
  const api = {
    on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: () => undefined,
    registerCommand: () => undefined,
    events,
  };
  loomPiExtension(api as never, () => []);
  const context = { cwd: repository, hasUI: false, sessionManager: { getSessionId: () => session.sessionId, getSessionFile: () => session.sessionFile } };
  const emit = async (event: string, payload: Record<string, unknown>): Promise<readonly unknown[]> => {
    const responses: unknown[] = [];
    for (const handler of handlers.get(event) ?? []) responses.push(await handler(payload, context));
    return responses;
  };
  return {
    spawn: (toolCallId: string, tasks: readonly SpawnItem[]) =>
      emit("tool_call", { toolName: "subagent", toolCallId, input: { tasks, agentScope: "user" } }),
    shutdown: () => emit("session_shutdown", { reason: "quit" }),
  };
}

/** A blocked guard verdict's reason. */
const blockedReason = (verdicts: readonly unknown[]): string => {
  const blocked = verdicts.find((verdict) => verdict !== undefined) as { block?: unknown; reason?: unknown } | undefined;
  if (blocked?.block !== true || typeof blocked.reason !== "string") throw new Error(`expected a block, got ${JSON.stringify(verdicts)}`);
  return blocked.reason;
};

const chunks = <T>(items: readonly T[]): readonly (readonly T[])[] =>
  Array.from({ length: Math.ceil(items.length / MAX_PI_ORCHESTRATION_BATCH_SIZE) }, (_, index) =>
    items.slice(index * MAX_PI_ORCHESTRATION_BATCH_SIZE, (index + 1) * MAX_PI_ORCHESTRATION_BATCH_SIZE));

describe("a review request travels to a Pi parent as its marker and reaches the child as its issued text", () => {
  it("prints each request's marker, expands it at the spawn guard, dispatches the issued text, and refuses a second spawn", async () => {
    const repository = reviewedRepository();
    await withFixturePiSession(repository, async () => {
      const session = fixtureSession(repository);
      process.env.PI_CODING_AGENT_DIR = reviewerAgentDirectory(session);
      const handle = value(createRunDirectory(join(repository, "runs"), "run.marker-spawn"));
      const started = await startStandaloneFacade(handle, { kind: "code", files: ["src/a.ts"], dryRun: false });
      if (!started.ok || started.action.kind !== "spawn-batch") throw new Error(`the façade issued no spawn batch: ${JSON.stringify(started)}`);
      const issued = started.action.requests;
      // Every reviewer is issued on the qualified emission route under a Pi
      // parent, so its admission authenticates the descriptor its text carries.
      expect(issued.every(({ task }) => task.includes("LOOM_EMISSION_DESCRIPTOR: "))).toBe(true);

      // Emission: the announced Pi parent is printed each request's marker, never its text.
      const printed = await emitToPiParent(handle, started.action, session.transport);
      expect(printed.map(({ task }) => task)).toEqual(issued.map(({ authority }) => renderReviewRequestMarker(authority.requestId)));

      const parent = piParent(repository, session);
      try {
        // Spawn: the orchestrator's call carries only the markers; the guard
        // admits it and Pi dispatches the issued texts in their place.
        for (const [index, chunk] of chunks(printed).entries()) {
          const items: SpawnItem[] = chunk.map(({ authority, task }) => ({ agent: authority.role, task, cwd: repository }));
          expect(await parent.spawn(`marker-call-${index}`, items)).toEqual([undefined]);
          const offset = index * MAX_PI_ORCHESTRATION_BATCH_SIZE;
          expect(items.map(({ task }) => task)).toEqual(issued.slice(offset, offset + chunk.length).map(({ task }) => task));
        }
        // Each request now has its one live Pi child.
        for (const { authority } of issued) {
          expect(handle.readRequestAttempt(authority)).toMatchObject({ ok: true, value: { kind: "live", spawn: { harness: "pi" } } });
        }

        // A second spawn of an already-spawned request is a duplicate
        // (`judgeSpawn`), refused with the child holding it.
        const [first] = printed;
        if (first === undefined) throw new Error("the façade printed no request");
        const reason = blockedReason(await parent.spawn("marker-call-duplicate", [{ agent: first.authority.role, task: first.task, cwd: repository }]));
        expect(reason).toMatch(new RegExp(`^BLOCKED: spawn item 1 \\(${first.authority.role}\\): duplicate spawn refused: issued request ${first.authority.requestId} attempt 1 already has a live attempt \\(Pi child `));
      } finally {
        await parent.shutdown();
      }
    });
  }, 60_000);

  it("refuses a marker spawned under another role, an id no bound run issued, and a malformed marker, each in its own words", async () => {
    const repository = reviewedRepository();
    await withFixturePiSession(repository, async () => {
      const session = fixtureSession(repository);
      process.env.PI_CODING_AGENT_DIR = reviewerAgentDirectory(session);
      const handle = value(createRunDirectory(join(repository, "runs"), "run.marker-refusals"));
      const started = await startStandaloneFacade(handle, { kind: "code", files: ["src/a.ts"], dryRun: false });
      if (!started.ok || started.action.kind !== "spawn-batch") throw new Error(`the façade issued no spawn batch: ${JSON.stringify(started)}`);
      const [request] = await emitToPiParent(handle, started.action, session.transport);
      if (request === undefined) throw new Error("the façade printed no request");
      const otherRole = STANDALONE_REVIEWER_ROLES.find((role) => role !== request.authority.role);
      if (otherRole === undefined) throw new Error("the catalog has a single standalone reviewer");

      const parent = piParent(repository, session);
      try {
        expect(blockedReason(await parent.spawn("refusal-agent", [{ agent: otherRole, task: request.task, cwd: repository }]))).toBe(
          `BLOCKED: spawn item 1 (${otherRole}): review request ${request.authority.requestId} refused: ` +
            `it was issued to ${request.authority.role}, not ${otherRole}; spawn it as ${request.authority.role}`,
        );
        // Claude Code's spelling of the right agent, which Pi's launcher does not know.
        expect(blockedReason(await parent.spawn("refusal-namespace", [{ agent: `loom:${request.authority.role}`, task: request.task, cwd: repository }])))
          .toContain(`spawn agent "${request.authority.role}", not "loom:${request.authority.role}"`);
        expect(blockedReason(await parent.spawn("refusal-unknown", [{ agent: request.authority.role, task: "LOOM_REVIEW_REQUEST: request:never-issued:1", cwd: repository }])))
          .toBe(`BLOCKED: spawn item 1 (${request.authority.role}): review request request:never-issued:1 refused: unknown request ` +
            "(no Pi session run binding issued request request:never-issued:1); spawn only an id the façade emitted in this session");
        expect(blockedReason(await parent.spawn("refusal-malformed", [{ agent: request.authority.role, task: `${request.task}\nplease hurry`, cwd: repository }])))
          .toMatch(/^BLOCKED: spawn item 1 \([a-z-]+\): review request marker refused: .*1 other line\(s\) beside it$/);
        // Nothing refused took the request: it is still spawnable.
        expect(handle.readRequestAttempt(request.authority)).toMatchObject({ ok: true, value: { kind: "unspawned" } });
      } finally {
        await parent.shutdown();
      }
    });
  }, 60_000);
});
