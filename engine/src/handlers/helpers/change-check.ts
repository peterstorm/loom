/**
 * `helper change-check` (ADR-0162): the Change Gate over the working tree.
 * Usage: bun cli.ts helper change-check [--base <ref>] [--fix]
 *
 * It judges everything that differs from the base, committed or not. The base
 * is the merge base of HEAD and `--base`, or of HEAD and the main branch when
 * none is named. It needs no TaskGraph and writes no protected state: its one
 * lasting write is a receipt, outside the repository.
 *
 * Exit 0 when every owed step passed, 2 when one failed, 1 when one could not
 * decide or the gate itself could not run.
 */

import { join, relative } from "node:path";
import { changeGateReceiptDir, DEFAULT_RULES_DIR, projectRulesDir, typeDiagnosticsCacheDir } from "../../config";
import {
  changeDigest,
  changeGateReceipt,
  changeScopeOf,
  lintVerdict,
  renderChangeGate,
  typecheckVerdict,
  undecided,
  type ChangeGateMode,
  type ChangeGateReceipt,
  type ChangeScope,
  type CheckedProject,
  type LintedFile,
  type StepVerdict,
} from "../../core/change-gate";
import { failure, success, type DomainResult } from "../../core/orchestration-contract/identity";
import type { ObservedTaskFile, TaskRecordDigest } from "../../core/task-record";
import type { TypeCheckOutcome } from "../../core/type-diagnostics";
import {
  freezeVerificationManifest,
  VERIFICATION_MANIFEST_SOURCE_PATH,
  type FrozenVerificationManifest,
} from "../../core/verification-manifest";
import { formatBlockMessage } from "../../linter/index";
import { runChangeGateSteps, runTestsIsolated, type ChangeGatePorts } from "../../orchestration/change-gate-runner";
import { runChangedLineMutation } from "../../orchestration/task-mutation-runner";
import { observeDeclaredFiles, writeTaskRecordFile } from "../../orchestration/task-record-file";
import type { HookHandler, HookResult } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { readFileOrAbsence } from "../../utils/file-absence";
import { runGit } from "../../utils/git-execution-policy";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "../../utils/workspace-digest";
import {
  checkInRunSlot,
  locateTypeCheckProject,
  runTsc,
  typeCheckCachePaths,
  type TypeCheckProject,
  type TypeCheckProjectRefusal,
} from "../type-diagnostics-runner";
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

const git = (root: string, args: readonly string[]): string => runGit(args, { output: "text", cwd: root });

/** The merge base of HEAD and the first ref that has one. */
function resolveBase(root: CanonicalRepositoryRoot, refs: readonly string[]): DomainResult<string, string> {
  const refused: string[] = [];
  for (const ref of refs) {
    try {
      return success(git(root, ["merge-base", "HEAD", ref]).trim());
    } catch (cause) {
      refused.push(`${ref} (${describeCause(cause)})`);
    }
  }
  return failure(`HEAD has no merge base with ${refused.join(", ")}; name one with --base <ref>`);
}

/** Every path whose working-tree bytes differ from the base, untracked files included, sorted. */
function changedPaths(root: CanonicalRepositoryRoot, base: string): readonly string[] {
  const listed = [
    git(root, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z", base, "--"]),
    git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--"]),
  ];
  return [...new Set(listed.flatMap((text) => text.split("\0")).filter((path) => path !== ""))].sort();
}

type ObservedChange = Readonly<{ files: readonly ObservedTaskFile[]; digest: TaskRecordDigest }>;

function observeChange(root: CanonicalRepositoryRoot, base: string): DomainResult<ObservedChange, string> {
  const observed = observeDeclaredFiles(root, changedPaths(root, base));
  return observed.ok ? success({ files: observed.value, digest: changeDigest(base, observed.value) }) : observed;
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

/**
 * The project that compiles `file`: the nearest one above it, or, for a file
 * no tsconfig sits above, the one at the runner's cwd, whose `include` may
 * reach outside its own directory.
 */
function projectOf(root: CanonicalRepositoryRoot, file: string, { runner }: Pick<ChangeScope, "runner">): DomainResult<TypeCheckProject, TypeCheckProjectRefusal> {
  const nearest = locateTypeCheckProject(join(root, file));
  return nearest.ok || nearest.error.kind === "no-compiler" || runner.kind === "undeclared"
    ? nearest
    : locateTypeCheckProject(join(root, runner.runner.cwd, "tsconfig.json"));
}

/** One project's compiler run. The gate keeps its own incremental cache, so it never contends with the advisory check. */
async function checkProject(project: TypeCheckProject): Promise<TypeCheckOutcome> {
  const paths = typeCheckCachePaths(join(typeDiagnosticsCacheDir(), "change-gate"), project.tsconfig);
  const check = { project, paths, deadlineMs: TYPECHECK_DEADLINE_MS, runCheck: runTsc, now: Date.now };
  return await checkInRunSlot(check, (outcome) => outcome) ?? { kind: "busy" };
}

async function typecheckChange(root: CanonicalRepositoryRoot, scope: Pick<ChangeScope, "compiled" | "runner">): Promise<StepVerdict> {
  const projects = new Map<string, TypeCheckProject>();
  for (const file of scope.compiled) {
    const located = projectOf(root, file, scope);
    if (located.ok) projects.set(located.value.tsconfig, located.value);
    else if (located.error.kind === "no-compiler") return undecided(located.error.reason);
  }
  const checked: CheckedProject[] = [];
  for (const project of projects.values()) {
    checked.push({ project: relative(root, project.tsconfig), outcome: await checkProject(project) });
  }
  return typecheckVerdict(checked);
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

/** One file per run, never overwritten: two answers about the same bytes are themselves worth knowing. */
function writeReceipt(receipt: ChangeGateReceipt, directory: string): DomainResult<string, string> {
  const name = `${receipt.digest}.${receipt.startedAt.replace(/[^0-9]/g, "")}.json`;
  return writeTaskRecordFile(join(directory, name), `${JSON.stringify(receipt, null, 2)}\n`, directory);
}

type Judged = Readonly<{ kind: "unchanged"; base: string }> | Readonly<{ kind: "judged"; receipt: ChangeGateReceipt }>;

async function judgeChange({ baseRefs, mode }: Arguments, ports: ChangeCheckPorts): Promise<DomainResult<Judged, string>> {
  const resolved = resolveCanonicalGitRepositoryRoot(ports.cwd());
  if (!resolved.ok) return failure(`${ports.cwd()} is not in a Git repository`);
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
  // A symlink's target is not this change's to judge, so it counts as no file the steps read.
  const scope = changeScopeOf(files.map((file) => ({ path: file.path, present: "bytes" in file && file.bytes !== null })), manifest.value);
  const steps = await runChangeGateSteps({ root, base: base.value, mode, scope }, ports);
  const after = observeChange(root, base.value);
  if (!after.ok) return after;
  if (after.value.digest !== digest) return failure("the change was edited while the gate ran; run it again once the files are settled");
  return success({ kind: "judged", receipt: changeGateReceipt({ mode, base: base.value, digest, startedAt }, steps) });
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
    const { receipt } = judged.value;
    const report = renderChangeGate(receipt);
    const written = writeReceipt(receipt, ports.receiptDirectory());
    if (!written.ok) return refuse(`the receipt could not be written (${written.error}); the result was:\n${report}`);
    const text = `${report}\nReceipt: ${written.value}`;
    if (receipt.outcome === "failed") return { kind: "block", message: text };
    if (receipt.outcome === "undecided") return { kind: "error", message: text };
    ports.write(`${text}\n`);
    return { kind: "passthrough" };
  };
}

export default createChangeCheckHandler();
