import { join } from "node:path";
import { match } from "ts-pattern";
import type { HookHandler, HookResult } from "../../types";
import {
  parseInterviewDigest,
  parseJudgeVerdict,
  rankPanelVerdicts,
  serializeCriteria,
  type AdmittedPanelRun,
  type PanelContractResult,
} from "../../core/panel-contract";
import {
  ARCHITECTURE_LAYOUT,
  argumentValue,
  contractError,
  parseRunBoundary,
  readPanelRun,
  readVerdicts,
  realRunDir,
  writeCanonicalOutput,
} from "./panel-run";

const LAYOUT = ARCHITECTURE_LAYOUT;

/**
 * Every operation this helper implements, in the order one run performs them.
 *
 * Exported for the same reason as REVIEW_PANEL_OPERATIONS: the `/loom --panel`
 * runbook must document all of them and drive them in this order, and
 * `tests/runbook-contract.test.ts` binds the prose to this list both ways.
 */
export const PANEL_CONTRACT_OPERATIONS = [
  "interview",
  "manifest",
  "criteria",
  "aggregate",
] as const;

const USAGE = `Usage: helper panel-contract <${PANEL_CONTRACT_OPERATIONS.join("|")}> [--runs-root <dir> --manifest <file> --designers <N>]`;

/** One parsed run-scoped invocation: every operation but the `interview` that
 *  produces the digest they all read. */
type RunScopedRequest = Readonly<{
  runsRoot: string;
  manifestPath: string;
  designerCount: number;
  operation: Exclude<(typeof PANEL_CONTRACT_OPERATIONS)[number], "interview">;
}>;

function parseRunScopedRequest(args: readonly string[]): RunScopedRequest | null {
  const kind = args[0];
  const manifestPath = argumentValue(args, "--manifest");
  const runsRoot = argumentValue(args, "--runs-root");
  const rawDesigners = argumentValue(args, "--designers");
  if (!manifestPath || !runsRoot || !rawDesigners || !/^\d+$/.test(rawDesigners)) return null;
  const designerCount = Number(rawDesigners);
  return kind === "manifest" || kind === "criteria" || kind === "aggregate"
    ? { runsRoot, manifestPath, designerCount, operation: kind }
    : null;
}

/** The shell's one translation of a core refusal into a hook diagnostic. */
function emit(result: PanelContractResult<string>): HookResult {
  return result.ok ? writeCanonicalOutput(result.value + "\n") : contractError(result.failure.contract, result.failure.errors);
}

/** Re-read and re-validate every verdict of `run` from disk, then rank. */
function aggregate(run: AdmittedPanelRun, runDir: string): HookResult {
  const resolved = realRunDir(runDir);
  if (!resolved.ok) return contractError("panel aggregate", resolved.errors);
  const verdicts = readVerdicts(runDir, LAYOUT, join(resolved.value, LAYOUT.verdictDir), run.criteria, (raw, expectedCriterion) =>
    parseJudgeVerdict(raw, expectedCriterion, run.candidates),
  );
  return verdicts.ok ? emit(rankPanelVerdicts(run, verdicts.value)) : contractError("panel verdicts", verdicts.errors);
}

/**
 * Validate untrusted panel handoffs at the imperative filesystem boundary.
 * The shell reads files and writes output; every rule decidable from the bytes
 * — interview parity, lens selection, manifest binding, criterion membership,
 * aggregation — is a pure `core/panel-contract` function.
 */
const handler: HookHandler = async (stdin, args) => {
  if (args[0] === "interview") {
    const parsed = parseInterviewDigest(stdin);
    if (!parsed.ok) return contractError("interview digest", parsed.errors);
    return writeCanonicalOutput(JSON.stringify(parsed.value, null, 2) + "\n");
  }

  const request = parseRunScopedRequest(args);
  if (request === null) return { kind: "error", message: USAGE };
  const { operation } = request;

  const boundary = parseRunBoundary(request.runsRoot, request.manifestPath);
  if (!boundary.ok) return contractError("panel run boundary", boundary.errors);
  const { runDir } = boundary.value;

  const admitted = readPanelRun(runDir, runDir, request.designerCount, operation === "aggregate" ? "with-candidates" : "before-candidates");
  if (!admitted.ok) return contractError(admitted.failure.contract, admitted.failure.errors);
  const run = admitted.value;

  return match(operation)
    .returnType<HookResult>()
    .with("manifest", () => ({ kind: "allow" }))
    .with("criteria", () => writeCanonicalOutput(serializeCriteria(run) + "\n"))
    .with("aggregate", () => aggregate(run, runDir))
    .exhaustive();
};

export default handler;
