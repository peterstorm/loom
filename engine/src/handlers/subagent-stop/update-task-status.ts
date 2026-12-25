/**
 * Resolve implementation completion into the Task's proof state.
 *
 * 1. Resolve test evidence — the agent's own epoch in the evidence ledger
 *    (execution-time ground truth) first; transcript regex as the labeled,
 *    lower-trust fallback
 * 2. Verify new tests via git diff plus added test-declaration and assertion counts
 * 3. Atomically persist evidence and the derived Proof aggregate
 * 4. Mark implemented only when every obligation is satisfied; otherwise keep
 *    the Task pending, then signal /wave-gate only when the Wave is complete
 */

import { readFileSync, realpathSync } from "node:fs";
import type { HookHandler, HookResult } from "../../types";
import { machineSource } from "../../config";
import { observeAttemptCodeRoot } from "../../orchestration/attempt-code-root";
import { IMPL_AGENTS } from "../../core/agent-catalog-projections";
import { StateManager } from "../../state-manager";
import { stripNamespace } from "../../utils/strip-namespace";
import { resolveAgentTranscriptPath, resolveAgentType } from "../../utils/agent-transcript-path";
import { transcriptWriteTargets } from "../../utils/repository-path";
import { readSettledJsonl } from "../../utils/read-settled-jsonl";
import { parseFilesModified } from "../../parsers/parse-files-modified";
import { parseBashTestOutput } from "../../parsers/parse-bash-test-output";
import { readPersistedOutput } from "../../utils/persisted-output";
import { parseSubagentLifecycleStdin } from "../../parsers/parse-subagent-lifecycle-input";
import {
  epochOf,
  eventsForEpoch,
  foldEvidence,
  loadMachine,
  missingRequirements,
  parseAgentId,
  parseAgentType,
  parseSessionId,
  readEvidence,
} from "../../machine";
import type { AgentId, AgentType, EvidenceRecord, LoadedMachine } from "../../machine";
import type { LedgerObservation } from "../../core/red-then-green-types";
import { TRUSTED_LEDGER_ONLY_POLICY } from "../../core/proof-obligations";
import { passthroughDiagnostic } from "../../utils/hook-diagnostic";
import type { ImplementationAuthorityObservation } from "../../implementation-attempt-sidecar";
import { parseCompleteClaudeJsonl } from "../../core/claude-transcript-integrity";
import {
  parseIsoInstant,
  type ImplementationAttemptAuthority,
} from "../../core/implementation-completion";
import {
  attributedTestRunJudge,
  capVerdictForMachineCompletion,
  resolveTestEvidence,
} from "../../core/implementation-evidence";
import { isWaveComplete, settleAttemptFault } from "../../core/implementation-application";
import { environmentFault, type AttemptFault } from "../../core/attempt-fault";
import { reportSettlement } from "../../core/settlement-remedy";
import {
  productionExactSettlementPorts,
  settleAndPersistExactImplementation,
} from "../helpers/exact-implementation-settlement";
import { describeCause } from "../../utils/describe-cause";
import { testEvidencePolicyAt } from "../../utils/test-evidence-policy-at";
import { regressionScope } from "../../core/regression-attribution";
// Historical callers import these shell utilities from this handler. Keep the
// surface while the implementation lives in the neutral shared shell module.
export {
  analyzeNewTests,
  collectDiff,
  collectNewTestEvidence,
  type DiffDeps,
} from "../helpers/task-local-completion";

/**
 * Is the agent's machine BOUND for evidence purposes? "invalid" counts as
 * bound: a machine definition exists for this agent — ground truth was
 * expected — so an empty ledger must surface as "degraded", not be
 * mislabeled as an unbound/legacy "fallback" run.
 */
export function isMachineBound(loaded: LoadedMachine): boolean {
  return loaded.kind !== "none";
}

/**
 * The dispatcher's pre-unbind ledger snapshot, as a discriminated union so
 * a FAILED read is never confused with a genuinely empty ledger:
 * - "snapshot"        — the ledger was read; `events` may legitimately be []
 * - "snapshot-failed" — the read THREW; ledger contents are unknown, so the
 *                       verdict is labeled snapshot-read-failed instead of
 *                       minting a misleading "degraded"
 * dispatch.ts builds it; this module consumes it — keep both in sync.
 */
export type EvidenceSnapshot =
  | { readonly kind: "snapshot"; readonly events: readonly EvidenceRecord[] }
  | { readonly kind: "snapshot-failed" };

/** The session ledger as this handler read it: its records, or why the read
 *  yielded none it can trust (a failed snapshot, a failed or impossible read). */
export type ClaudeLedgerRead =
  | Readonly<{ kind: "read"; records: readonly EvidenceRecord[] }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

/**
 * The agent's own attempt epoch, as exact settlement judges it (I6): the
 * epoch's events in ledger order, duplicate deliveries dropped by the same
 * fold `resolveTestEvidence` and the machine read. A ledger that was never
 * read, or an agent identity that names no epoch, is `unreadable` — never an
 * empty epoch, which would read as "the agent ran nothing".
 */
export function claudeEpochLedger(
  read: ClaudeLedgerRead,
  agentId: AgentId | null,
  agentType: AgentType | null,
): LedgerObservation {
  if (read.kind === "unreadable") return Object.freeze({ kind: "unreadable", reason: read.reason });
  if (agentId === null || agentType === null) {
    return Object.freeze({
      kind: "unreadable",
      reason: `the stop names no parseable ${agentId === null ? "agent id" : "agent type"}, so no ledger epoch is its own`,
    });
  }
  return Object.freeze({ kind: "read", events: Object.freeze(eventsForEpoch(read.records, epochOf(agentId, agentType))) });
}

/**
 * Why a stop has no ledger epoch to read:
 * - `unnamed`: nothing went wrong while reading, but the stop names no session,
 *   or no agent whose epoch it would be. The test verdict falls back as for an
 *   epoch without events;
 * - `failed`: a ledger the stop does name could not be read, or its session id
 *   does not parse. Its contents are unknown, so the test verdict is labeled
 *   snapshot-read-failed and no machine requirement is judged unmet.
 */
type NoStopLedger = Readonly<{ kind: "unnamed" | "failed"; reason: string }>;

/** The stop's own ledger epoch, or why there is none. */
type StopLedger = Extract<LedgerObservation, { kind: "read" }> | NoStopLedger;

/** The epoch as settlement reads it: whatever the reason, one that was not read is `unreadable`. */
const ledgerObservationOf = (stop: StopLedger): LedgerObservation =>
  stop.kind === "read" ? stop : Object.freeze({ kind: "unreadable", reason: stop.reason });

/** The session ledger behind one stop. A read that failed is said on stderr and never returned as an empty ledger ("degraded"). */
function readSessionLedger(
  sessionId: string | undefined,
  snapshot: EvidenceSnapshot | undefined,
): Extract<ClaudeLedgerRead, { kind: "read" }> | NoStopLedger {
  const failed = (note: string, reason: string): NoStopLedger => {
    process.stderr.write(`update-task-status: ${note}\n`);
    return { kind: "failed", reason };
  };
  if (snapshot?.kind === "snapshot") return { kind: "read", records: snapshot.events };
  if (snapshot?.kind === "snapshot-failed") {
    return failed(
      `evidence snapshot for ${sessionId} failed — ledger unavailable; verdict will be labeled snapshot-read-failed`,
      `the dispatcher's evidence snapshot for ${sessionId} failed`,
    );
  }
  // Standalone route (no dispatcher snapshot): read the ledger directly, but
  // parse the session id at this boundary first — an unparseable id names no
  // ledger file. A PRESENT-but-unparseable one is a failed read, mirroring
  // dispatch.ts: the ledger was never read, so it is not empty.
  const noSession = "the stop names no valid session id, so no evidence ledger was read";
  if (!sessionId) return { kind: "unnamed", reason: noSession };
  const parsed = parseSessionId(sessionId);
  if (parsed === null) return failed(`invalid session id ${sessionId} — ledger not read; verdict labeled snapshot-read-failed`, noSession);
  try {
    return { kind: "read", records: readEvidence(parsed) };
  } catch (error) {
    const reason = `evidence ledger read failed for ${parsed}: ${describeCause(error)}`;
    return failed(`${reason}; verdict labeled snapshot-read-failed`, reason);
  }
}

/**
 * The one epoch the test verdict, exact settlement (I6) and a fault's
 * settlement (its Problem Reports, ADR-0178) all read. The agent's identity is
 * parsed before the epoch is built: an `agent_id` with a reserved or
 * path-unsafe character could never have been bound or recorded, so it names
 * no epoch (`unnamed`), never another agent's.
 */
function readStopLedger(
  input: Readonly<{ session_id?: string; agent_id?: string }>,
  agentType: string,
  snapshot: EvidenceSnapshot | undefined,
): StopLedger {
  const session = readSessionLedger(input.session_id, snapshot);
  if (session.kind !== "read") return session;
  const agentId = input.agent_id ? parseAgentId(input.agent_id) : null;
  const epoch = claudeEpochLedger(session, agentId, parseAgentType(agentType));
  return epoch.kind === "read" ? epoch : { kind: "unnamed", reason: epoch.reason };
}

/**
 * Settle the attempt `authority` names on the fault that kept this stop from
 * observing it, under the State File lock (ADR-0130): the one shell for every
 * observation this stop cannot make (transcript, project boundary,
 * modified-file evidence). An environment fault settles a non-consuming
 * `infrastructure-blocked` receipt that counts toward the Environment Block
 * Cap; an agent fault consumes the attempt. Either way the message names the
 * settlement and its remedy. A stale or duplicate delivery is ignored and
 * named, never reported as settled.
 */
async function settleFault(
  manager: StateManager,
  authority: ImplementationAttemptAuthority,
  fault: AttemptFault,
  ledger: LedgerObservation,
): Promise<HookResult> {
  const observedAt = parseIsoInstant(new Date().toISOString(), "Claude attempt fault instant");
  if (!observedAt.ok) {
    return { kind: "error", message: `update-task-status: ${observedAt.error.errors.join("; ")}` };
  }
  const settlement = await manager.updateAndReturn((state) => {
    const applied = settleAttemptFault(state, authority, observedAt.value, fault, ledger);
    return { state: applied.kind === "applied" ? applied.state : state, value: applied };
  });
  if (settlement.kind === "error") {
    return {
      kind: "error",
      message: `update-task-status: Oracle ${fault.party} fault settlement failed: ${JSON.stringify(settlement.error)}`,
    };
  }
  if (settlement.kind === "ignored") {
    return {
      kind: "error",
      message: `update-task-status: ${fault.detail}; the unobservable Claude delivery was ignored as ${settlement.reason}; current authority was preserved`,
    };
  }
  return {
    kind: "error",
    message:
      `update-task-status: ${authority.taskId} cannot become implemented: ` +
      reportSettlement(authority.taskId, settlement),
  };
}

/**
 * Handler core. `evidenceSnapshot` lets the dispatcher pass ledger records
 * captured BEFORE cleanup unbound the machine: attribution runs through the
 * live binding, so once cleanup has unbound it this epoch's own records can no
 * longer be told apart from a sibling's by reading the file here. (The bind
 * itself no longer truncates — see `bindMachineAgent` in machine/ledger.ts,
 * which documents why that was removed.) Standalone invocation (no snapshot)
 * reads the ledger directly.
 */
export const runUpdateTaskStatus = async (
  stdin: string,
  _args: string[],
  evidenceSnapshot?: EvidenceSnapshot,
  authorityObservation?: ImplementationAuthorityObservation,
): Promise<HookResult> => {
  // Guard the standalone CLI route: dispatch parses stdin before calling
  // handlers, but this handler is also registered directly (KNOWN_HANDLERS),
  // where a bare JSON.parse throw would surface as an uncontextualized
  // "Hook error" (mirrors cleanup-subagent-flag).
  const parsedInput = parseSubagentLifecycleStdin("SubagentStop", stdin);
  if (!parsedInput.ok) {
    return {
      kind: "error",
      message: `update-task-status: invalid SubagentStop input — task status and test evidence NOT updated: ${parsedInput.error}`,
    };
  }
  const input = parsedInput.value;
  // Claude Code does not send agent_type; fall back to the metadata the
  // harness writes beside the transcript. This handler is also registered
  // standalone (KNOWN_HANDLERS), so it cannot assume the dispatcher already
  // resolved it.
  const agentType = stripNamespace(resolveAgentType(input));
  if (agentType === "" && authorityObservation?.kind !== "authority-observed") {
    return {
      kind: "error",
      message: "update-task-status: SubagentStop Agent identity is unavailable — task status and test evidence NOT updated",
    };
  }

  // A parsed sidecar is stronger routing authority than optional Claude
  // agent_type metadata. Dispatch passes the retained snapshot before cleanup;
  // the standalone route still requires a recognized implementation Agent.
  if (!IMPL_AGENTS.has(agentType) && authorityObservation?.kind !== "authority-observed") {
    return { kind: "passthrough" };
  }

  let mgr: StateManager | null;
  try {
    mgr = StateManager.fromSession(input.session_id);
  } catch (error) {
    return {
      kind: "error",
      message: `update-task-status: session TaskGraph authority unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!mgr) {
    return {
      kind: "error",
      message: `update-task-status: no TaskGraph authority for session ${JSON.stringify(input.session_id)} — task status and test evidence NOT updated`,
    };
  }

  const authority = authorityObservation?.kind === "authority-observed"
    ? authorityObservation.sidecar.authority
    : null;
  const graphBeforeTranscript = mgr.load();
  const executing = graphBeforeTranscript.tasks.some((task) => task.active_implementation_attempt !== undefined);
  // A sidecar that exists but cannot be read is lost authority whether or not
  // a Task still executes: its attempt may already have been released or
  // reclaimed, so only an error keeps the lost settlement visible. An absent
  // sidecar loses something only while a Task executes.
  if (authorityObservation?.kind === "authority-unavailable" &&
      (executing || authorityObservation.failure.kind !== "missing-sidecar")) {
    return {
      kind: "error",
      message: `update-task-status: ${authorityObservation.failure.kind}: ${authorityObservation.failure.message}; ` +
        (executing ? "implementation authority was preserved" : "no Task is executing and nothing was settled"),
    };
  }
  if (authorityObservation === undefined && executing) {
    return {
      kind: "error",
      message: "update-task-status: implementation settlement requires a snapshotted Claude authority sidecar; execution authority was preserved",
    };
  }
  if (authorityObservation?.kind === "authority-observed") {
    let managerGraphPath: string;
    try {
      managerGraphPath = realpathSync.native(mgr.getPath());
    } catch (error) {
      return {
        kind: "error",
        message: `update-task-status: cannot canonicalize session TaskGraph path: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (managerGraphPath !== authorityObservation.sidecar.canonicalTaskGraphPath) {
      return {
        kind: "error",
        message: "update-task-status: implementation sidecar belongs to a different canonical TaskGraph; execution authority was preserved",
      };
    }
    const observedAuthority = authorityObservation.sidecar.authority;
    const task = graphBeforeTranscript.tasks.find((candidate) => candidate.id === observedAuthority.taskId);
    const alreadyReceipted = task?.implementation_attempt_history?.some(
      (receipt) => receipt.authorityDigest === observedAuthority.authorityDigest,
    ) === true;
    if (!alreadyReceipted && (
      task?.active_implementation_attempt?.authorityDigest !== observedAuthority.authorityDigest ||
      !(graphBeforeTranscript.executing_tasks ?? []).includes(observedAuthority.taskId)
    )) {
      return {
        kind: "error",
        message: `update-task-status: stale implementation authority for ${observedAuthority.taskId}; late result was ignored without releasing the current attempt`,
      };
    }
  }

  // Every executing Task carries an attempt (the State File refuses any other,
  // ADR-0098), an attempt without this stop's sidecar and an unreadable sidecar
  // were refused above. A stop with no authority therefore found no sidecar and
  // nothing executing: nothing to settle, and the diagnostic names why.
  if (authority === null) {
    const absence = authorityObservation?.kind === "authority-unavailable" ? `: ${authorityObservation.failure.message}` : "";
    return passthroughDiagnostic(
      `update-task-status: ${agentType} stopped without implementation attempt authority and no Task is executing; nothing was settled${absence}\n`,
    );
  }

  // Read before the transcript, so an attempt settled on a fault of the
  // transcript still has its Problem Reports collected.
  const stopLedger = readStopLedger(input, agentType, evidenceSnapshot);
  const epochLedger = ledgerObservationOf(stopLedger);
  const snapshotFailed = stopLedger.kind === "failed";
  const settleOnFault = (fault: AttemptFault): Promise<HookResult> => settleFault(mgr, authority, fault, epochLedger);

  // Parse transcript (read file content, then parse). The path is RESOLVED,
  // not read off the payload: an available supplied `agent_transcript_path`
  // wins; an unavailable or absent supplied path falls back to the derived
  // on-disk location. Exact settlement requires this transcript, so an
  // unlocatable or unreadable one becomes an infrastructure receipt.
  const transcriptPath = resolveAgentTranscriptPath(input);
  if (transcriptPath === null) {
    return settleOnFault(environmentFault(
      "transcript-unavailable",
      "Claude transcript unavailable: no resolvable transcript path",
    ));
  }
  let rawTranscript: string;
  try {
    rawTranscript = await readSettledJsonl(() => readFileSync(transcriptPath, "utf-8"));
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return settleOnFault(environmentFault("transcript-unavailable", `Claude transcript unreadable: ${cause}`));
  }
  // Exact settlement cannot consume partial JSONL. Parse the complete
  // transcript before any file or test evidence extractor runs; a
  // malformed/truncated tail invalidates otherwise-valid earlier records.
  // The harness writes the JSONL, so a malformed one is the environment's.
  //
  // Unlike Pi (`transcriptDefectFault`), no Claude transcript defect is the
  // agent's own fault (ADR-0130). Claude Code writes every record, and the
  // tool_use id, name and input object this parser requires are the API's,
  // not the model's: a tool call whose arguments fail its schema is refused
  // by Claude Code before it runs and never reaches the transcript as a write,
  // and `parseFilesModified` skips a write input whose path is not a string.
  // So a defect here can only be the harness's, and costs no semantic attempt.
  const integrity = parseCompleteClaudeJsonl(rawTranscript);
  if (integrity.kind === "malformed") {
    return settleOnFault(environmentFault("transcript-malformed", integrity.reason));
  }
  const transcriptContent = integrity.transcript;
  // A Pi session handed to this Claude reader is refused, not read as an
  // empty write set: a shrunken files_modified shrinks the Wave Gate lint set.
  const writeEvidence = parseFilesModified(transcriptContent);
  if (!writeEvidence.ok) {
    return settleOnFault(environmentFault(
      "transcript-malformed",
      `Claude transcript unusable: ${writeEvidence.error}`,
    ));
  }
  const rawFilesModified = writeEvidence.value;
  const bashTestOutput = parseBashTestOutput(transcriptContent, readPersistedOutput);

  // Identity comes only from the snapshotted sidecar.
  const taskId = authority.taskId;
  const state = mgr.load();
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) {
    return {
      kind: "error",
      message:
        `update-task-status: attempt authority names unknown task ${taskId}; ` +
        `known tasks: ${state.tasks.map((candidate) => candidate.id).join(", ") || "<none>"}. ` +
        "Implementation evidence was NOT stored.",
    };
  }

  // Resolved once (ADR-0116): transcript write evidence and every Task path
  // settlement compares with the root go through the one supplied-path entry
  // point, so a write named through a symlinked alias of the repository is
  // credited as the repository's own.
  const codeRoot = observeAttemptCodeRoot(mgr.getPath(), taskId);
  if (!codeRoot.ok) {
    return settleOnFault(environmentFault(
      "project-boundary-unavailable",
      `Claude TaskGraph project boundary unavailable: ${codeRoot.reason}`,
    ));
  }
  const repositoryRoot = codeRoot.root;

  // Invalid path evidence makes the attempt's byte effects unobservable, so
  // it settles under the lock and conservatively invalidates changed-byte
  // authority; clearing only executing_tasks could leave a re-executed
  // implemented Task green on evidence from before this attempt. Whose fault
  // it is decides how (ADR-0130): a path the agent wrote unsafely consumes the
  // attempt; a filesystem that withheld the answer is an environment block.
  const writes = transcriptWriteTargets(repositoryRoot, rawFilesModified, "transcript files_modified", taskId);
  if (!writes.ok) return settleOnFault(writes.error);
  const filesModified = [...writes.value];

  // Section 1: Test evidence — the agent's OWN epoch in the ledger first
  // (execution-time ground truth, attribution via agent_id), transcript
  // regex as explicit labeled fallback. Foreign epochs are never consulted.
  // The Agent type is PARSED before loadMachine: a reserved or path-unsafe
  // character in the hook input could never have been bound (the bind boundary
  // rejects it) and must never name a machine file. An unparseable one yields
  // no machine, which routes to the existing fallback path.
  const machineAgentType = parseAgentType(agentType);
  // machineSource() is resolved at call time (not the import-frozen constant)
  // so a re-pointed LOOM_MACHINES_DIR is honored without a module reload —
  // the same dir and pins the gate and recorder consult.
  const loadedMachine: LoadedMachine =
    machineAgentType !== null ? loadMachine(machineSource(), machineAgentType) : { kind: "none" };
  const machineBound = isMachineBound(loadedMachine);
  const epochEvents = epochLedger.kind === "read" ? epochLedger.events : [];
  // A failure in a file only unsettled siblings of this Wave declare is
  // theirs to fix, not this Task's (ADR-0080). The roster comes from the
  // pre-lock graph, so a sibling that settles meanwhile still excuses
  // failures in its files for this settlement; the Wave Gate judges them.
  const scope = regressionScope(state.tasks, task, repositoryRoot);
  let testEvidence = resolveTestEvidence(
    epochEvents,
    testEvidencePolicyAt(state.test_evidence, repositoryRoot, task),
    bashTestOutput,
    machineBound,
    snapshotFailed,
    scope,
  );
  // Machine-bound agents don't self-report completion: fold this epoch's
  // evidence through the machine and consult its terminal requirements —
  // unmet requirements cap a trusted-pass at untrusted, labeled with what is
  // missing. Skipped when the snapshot failed (ledger contents unknown — the
  // snapshot-read-failed label already says so) and for invalid machines
  // (nothing to fold; the gate fails closed on those independently).
  if (!snapshotFailed && loadedMachine.kind === "machine") {
    const missing = missingRequirements(
      loadedMachine.machine,
      // The same attribution, so an attributed pass satisfies TestRunPassed.
      foldEvidence(loadedMachine.machine, epochEvents, attributedTestRunJudge(scope)),
    );
    const capped = capVerdictForMachineCompletion(testEvidence, missing);
    if (capped !== testEvidence) {
      process.stderr.write(
        `update-task-status: machine ${loadedMachine.machine.agent} reports unmet terminal requirements — capping verdict at untrusted (${capped.result.verdict === "untrusted" ? capped.result.label : ""})\n`,
      );
      testEvidence = capped;
    }
  }

  // Section 3: one exact settlement under the State File lock; the byte
  // observation and new-test evidence are read against the locked Task.
  const observedAt = parseIsoInstant(new Date().toISOString(), "Claude implementation observation instant");
  if (!observedAt.ok) return { kind: "error", message: observedAt.error.errors.join("; ") };
  const { application: settlement } = await settleAndPersistExactImplementation(mgr, {
    transport: "Claude",
    authority,
    observedAt: observedAt.value,
    parserModifiedPaths: filesModified,
    parserPathLabel: "Claude transcript files_modified",
    taskCompleted: true,
    test: testEvidence,
    proofEvaluationPolicy: TRUSTED_LEDGER_ONLY_POLICY,
    ledger: epochLedger,
  }, productionExactSettlementPorts(repositoryRoot, mgr.getPath()));
  if (settlement.kind === "error") {
    return {
      kind: "error",
      message: `update-task-status: Oracle settlement failed: ${JSON.stringify(settlement.error)}`,
    };
  }
  if (settlement.kind === "ignored") {
    return passthroughDiagnostic(
      `update-task-status: ${authority.taskId} result ignored (${settlement.reason}); current authority preserved\n`,
    );
  }
  const reported = reportSettlement(authority.taskId, settlement);
  process.stderr.write(`Task ${authority.taskId} settlement: ${reported}.\n`);
  const updated = settlement.state;
  const currentWave = updated.current_wave ?? 1;
  if (isWaveComplete(updated, currentWave)) {
    process.stderr.write(`\nWave ${currentWave} implementation complete. Run: /wave-gate\n`);
  }
  return settlement.transition.kind === "infrastructure-blocked"
    ? {
        kind: "error",
        message: `update-task-status: ${authority.taskId} completion infrastructure unavailable; exact attempt was released with an Oracle receipt: ${reported}`,
      }
    : { kind: "passthrough" };
};

const handler: HookHandler = (stdin, args) => runUpdateTaskStatus(stdin, args);

export default handler;
