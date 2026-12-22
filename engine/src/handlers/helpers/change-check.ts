/**
 * `helper change-check` (ADR-0162): the Change Gate over the working tree.
 * Usage: bun cli.ts helper change-check [--base <ref>] [--fix]
 *
 * It judges everything that differs from the base, committed or not. The base
 * is the merge base of HEAD and `--base`, or of HEAD and the main branch when
 * none is named. It needs no TaskGraph and writes no protected state: it keeps
 * a receipt and the compiler's incremental cache, both outside the repository.
 *
 * Exit 0 when every owed step passed or is excepted by the newest commit
 * (ADR-0165), 2 when one failed, 1 when one could not decide or the gate
 * itself could not run.
 */

import { join, relative } from "node:path";
import { changeGateReceiptDir, DEFAULT_RULES_DIR, projectRulesDir, typeDiagnosticsCacheDir } from "../../config";
import {
  changeGateReceipt,
  changeScopeOf,
  lintVerdict,
  renderChangeGate,
  typecheckVerdict,
  undecided,
  type ChangeGateMode,
  type ChangeGateReceipt,
  type ChangeScope,
  type ChangedPath,
  type CheckedProject,
  type LintedFile,
  type StepRecord,
  type StepVerdict,
} from "../../core/change-gate";
import { standingOfStep, type StepStanding } from "../../core/gate-exception";
import { failure, success, type DomainResult } from "../../core/orchestration-contract/identity";
import type { ObservedTaskFile } from "../../core/task-record";
import type { TypeCheckOutcome } from "../../core/type-diagnostics";
import {
  freezeVerificationManifest,
  VERIFICATION_MANIFEST_SOURCE_PATH,
  type FrozenVerificationManifest,
} from "../../core/verification-manifest";
import { formatBlockMessage } from "../../linter/index";
import { committedExceptions, observeChange, writeReceipt, type CommitExceptions } from "../../orchestration/change-gate-evidence";
import { runChangeGateSteps, runTestsIsolated, type ChangeGatePorts } from "../../orchestration/change-gate-runner";
import { runChangedLineMutation } from "../../orchestration/task-mutation-runner";
import type { HookHandler, HookResult } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { readFileOrAbsence } from "../../utils/file-absence";
import { runGit } from "../../utils/git-execution-policy";
import { worktreeVisibleLeaves } from "../../utils/git-leaves";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "../../utils/workspace-digest";
import { placeTypeCheck } from "../type-check-placement";
import { checkInRunSlot, runTsc, typeCheckCachePaths, type TypeCheckProject } from "../type-diagnostics-runner";
import { argumentValue, hasFlag, unconsumedValueArguments } from "./cli-args";
import { lintFiles } from "./lint-wave-gate";

/** A cold whole-program check of a large repository takes minutes; the advisory check's 30 s would never decide one. */
const TYPECHECK_DEADLINE_MS = 5 * 60_000;

const DEFAULT_BASE_REFS = ["origin/main", "origin/master", "main", "master"] as const;

export type ChangeCheckPorts = ChangeGatePorts & Readonly<{
  cwd: () => string;
  receiptDirectory: () => string;
  write: (text: string) => void;
}>;

// ---------------------------------------------------------------------------
// The change
// ---------------------------------------------------------------------------

type Arguments = Readonly<{ baseRefs: readonly string[]; mode: ChangeGateMode }>;

function parseArguments(args: readonly string[]): DomainResult<Arguments, string> {
  const unknown = unconsumedValueArguments(args, new Set(["--base"])).filter((token) => token !== "--fix");
  if (unknown.length > 0) return failure(`unknown or unconsumed argument(s): ${unknown.join(" ")}`);
  const base = argumentValue(args, "--base");
  if (base === null && hasFlag(args, "--base")) return failure("--base needs a ref");
  return success({ baseRefs: base === null ? DEFAULT_BASE_REFS : [base], mode: hasFlag(args, "--fix") ? "fix" : "change" });
}

/** The merge base of HEAD and the first ref that has one. */
function resolveBase(root: CanonicalRepositoryRoot, refs: readonly string[]): DomainResult<string, string> {
  const refused: string[] = [];
  for (const ref of refs) {
    try {
      return success(runGit(["merge-base", "HEAD", ref], { output: "text", cwd: root }).trim());
    } catch (cause) {
      refused.push(`${ref} (${describeCause(cause)})`);
    }
  }
  return failure(`HEAD has no merge base with ${refused.join(", ")}; name one with --base <ref>`);
}

/** The project's own manifest, or null when it has none. */
function readManifest(root: CanonicalRepositoryRoot): DomainResult<FrozenVerificationManifest | null, string> {
  const read = readFileOrAbsence(join(root, VERIFICATION_MANIFEST_SOURCE_PATH));
  if (read.kind === "absent") return success(null);
  if (read.kind === "refused") return failure(`${VERIFICATION_MANIFEST_SOURCE_PATH}: ${describeCause(read.cause)}`);
  const frozen = freezeVerificationManifest(read.bytes);
  return frozen.ok ? success(frozen.value) : failure(`${VERIFICATION_MANIFEST_SOURCE_PATH}: ${frozen.error.errors.join("; ")}`);
}

// ---------------------------------------------------------------------------
// The lint and typecheck adapters
// ---------------------------------------------------------------------------

function lintChange(root: CanonicalRepositoryRoot, files: readonly string[]): StepVerdict {
  const linted = lintFiles(files.map((file) => join(root, file)), DEFAULT_RULES_DIR, projectRulesDir(root));
  return lintVerdict(linted.map(({ result, output }): LintedFile =>
    result.kind === "pass" ? { kind: "clean" } : { kind: result.kind, text: formatBlockMessage(output) }));
}

/** One project's compiler run. The gate keeps its own incremental cache, so it never contends with the advisory check. */
async function checkProject(project: TypeCheckProject): Promise<TypeCheckOutcome> {
  const paths = typeCheckCachePaths(join(typeDiagnosticsCacheDir(), "change-gate"), project.tsconfig);
  const check = { project, paths, deadlineMs: TYPECHECK_DEADLINE_MS, runCheck: runTsc, now: Date.now };
  const checked = await checkInRunSlot(check, (outcome) => outcome);
  return checked.kind === "busy" ? checked : checked.value;
}

async function typecheckChange(root: CanonicalRepositoryRoot, scope: ChangeScope): Promise<StepVerdict> {
  const placed = await placeTypeCheck(root, scope);
  if (!placed.ok) return undecided(placed.error);
  const { projects, uncompiled, ungoverned } = placed.value;
  const checked: CheckedProject[] = [];
  for (const project of projects) {
    checked.push({ project: relative(root, project.tsconfig), outcome: await checkProject(project) });
  }
  return typecheckVerdict({ projects: checked, uncompiled, ungoverned });
}

const PRODUCTION_PORTS: ChangeCheckPorts = Object.freeze({
  lint: lintChange,
  typecheck: typecheckChange,
  runTests: runTestsIsolated,
  mutate: runChangedLineMutation,
  now: () => Date.now(),
  cwd: () => process.cwd(),
  receiptDirectory: () => changeGateReceiptDir(),
  write: (text: string) => {
    process.stdout.write(text);
  },
});

// ---------------------------------------------------------------------------
// The helper
// ---------------------------------------------------------------------------

const standingOf = (file: ObservedTaskFile): ChangedPath["standing"] => "bytes" in file && file.bytes !== null ? "file" : "gone";

/** Every regular file the working tree holds, tracked or not, ignored ones aside. */
const workingTreeFiles = (root: CanonicalRepositoryRoot): readonly string[] =>
  worktreeVisibleLeaves(root, ".").flatMap((leaf) => leaf.kind === "file" ? [leaf.path] : []);

type Judged = Readonly<{ kind: "unchanged"; base: string }> | Readonly<{ kind: "judged"; receipt: ChangeGateReceipt; declared: CommitExceptions | null }>;

async function judgeChange({ baseRefs, mode }: Arguments, ports: ChangeCheckPorts): Promise<DomainResult<Judged, string>> {
  const resolved = resolveCanonicalGitRepositoryRoot(ports.cwd());
  if (!resolved.ok) return failure(`no Git repository was found from ${ports.cwd()}: ${JSON.stringify(resolved.error)}`);
  const root = resolved.value;
  const base = resolveBase(root, baseRefs);
  if (!base.ok) return base;
  const manifest = readManifest(root);
  if (!manifest.ok) return manifest;
  const change = observeChange(root, base.value);
  if (!change.ok) return change;
  const { files, digest } = change.value;
  if (files.length === 0) return success({ kind: "unchanged", base: base.value });

  const startedAt = new Date(ports.now()).toISOString();
  const changed = files.map((file): ChangedPath => ({ path: file.path, standing: standingOf(file) }));
  const scope = changeScopeOf(changed, workingTreeFiles(root), manifest.value);
  const steps = await runChangeGateSteps({ root, base: base.value, mode, scope }, ports);
  const after = observeChange(root, base.value);
  if (!after.ok) return after;
  if (after.value.digest !== digest) return failure("the change was edited while the gate ran; run it again once the files are settled");
  const receipt = changeGateReceipt({ mode, base: base.value, digest, startedAt }, steps);
  return success({ kind: "judged", receipt, declared: committedExceptions(root, base.value) });
}

/** What the newest commit's exceptions come to, a line each, and whether nothing is left in the way. */
function withExceptions({ steps }: ChangeGateReceipt, declared: CommitExceptions | null): Readonly<{ clear: boolean; lines: readonly string[] }> {
  const records: readonly StepRecord[] = steps;
  const standings = records.map((record): readonly [StepRecord, StepStanding] => [record, standingOfStep(record, declared?.exceptions ?? [])]);
  const by = `by commit ${declared?.commit.slice(0, 12) ?? ""}`;
  return {
    clear: standings.every(([, { kind }]) => kind !== "blocked"),
    lines: [
      ...standings.flatMap(([{ step }, standing]) => standing.kind === "excepted" ? [`Excepted ${by}: ${step}: ${standing.exception.reason}`] : []),
      ...(declared?.malformed ?? []).map((value) => `Ignored ${by}, not "<step>: <reason>" for a step named once: ${value}`),
    ],
  };
}

const refuse = (message: string): HookResult => ({ kind: "error", message: `change-check: ${message}` });

export function createChangeCheckHandler(overrides: Partial<ChangeCheckPorts> = {}): HookHandler {
  const ports: ChangeCheckPorts = { ...PRODUCTION_PORTS, ...overrides };
  return async (_stdin, args) => {
    const parsed = parseArguments(args);
    if (!parsed.ok) return refuse(parsed.error);
    let judged: DomainResult<Judged, string>;
    try {
      judged = await judgeChange(parsed.value, ports);
    } catch (cause) {
      return refuse(describeCause(cause));
    }
    if (!judged.ok) return refuse(judged.error);
    if (judged.value.kind === "unchanged") {
      ports.write(`Change Gate: nothing differs from ${judged.value.base.slice(0, 12)}.\n`);
      return { kind: "passthrough" };
    }
    const { receipt, declared } = judged.value;
    const { clear, lines } = withExceptions(receipt, declared);
    const written = writeReceipt(receipt, ports.receiptDirectory());
    const text = [renderChangeGate(receipt), ...lines, `Receipt: ${written.ok ? written.value : `not written (${written.error})`}`].join("\n");
    if (!clear && receipt.outcome === "failed") return { kind: "block", message: text };
    if (!written.ok) return refuse(text);
    if (!clear) return { kind: "error", message: text };
    ports.write(`${text}\n`);
    return { kind: "passthrough" };
  };
}

export default createChangeCheckHandler();
