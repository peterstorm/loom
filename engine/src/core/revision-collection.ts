/**
 * Whether the acceptance tests of a revised contract still load (loom#376,
 * ADR-0185). A Contract Revision freezes what the operator wrote; a file the
 * runner cannot load stays broken for every run after it, because no Task may
 * put it right.
 *
 * A file that does not load today is not broken for that alone: a revised
 * test may use a type its claimants have not implemented yet. So the tests are
 * tried twice in an isolated copy: over the repository as it is, and, when
 * that fails, with the engine's stubs of the revised types in place of the
 * files it once wrote as stubs. A file that does not load over its own
 * contract's stubs is the contract's fault.
 *
 * A runner that compiles everything at once writes no report when one file is
 * wrong, whichever that is. Its silence is the tests' fault only when it
 * reports again once they are gone (`control`). A runner may also leave out of
 * its report only the files it could not load, as Bun does; one it does not
 * collect looks the same, so a file left out of both runs refuses nothing.
 *
 * Everything else is `untold`, which refuses nothing. Pure over injected
 * runs: the shell (`orchestration/revision-collection-probe.ts`) makes the
 * copy, stages the stubs and runs the runner.
 */

import { match, P } from "ts-pattern";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import type { MatrixTestRun } from "./owner-verification/types";
import { attributeReportedFile } from "./report-file-attribution";
import { readTestReport, reportedException, reportedTestcases } from "./structured-test-report";
import { samePlanPath } from "./plan-path-match";
import { readCollectionRun, type CollectionRun } from "./test-collection";

/** One acceptance file the runner could not load, and the exception it reports. */
export type UnloadedFile = Readonly<{ file: string; exception: string }>;

/** The runner ended without a report; `ends` is how its output ends. */
type NoReport = Readonly<{ kind: "no-report"; ends: readonly string[] }>;

/** A run that ended and showed no loaded contract. */
type Failure =
  | Readonly<{ kind: "not-loaded"; files: NonEmpty<UnloadedFile> }>
  /** The report says nothing of these files, and of no file that it did not load. */
  | Readonly<{ kind: "left-out"; files: NonEmpty<string>; ends: readonly string[] }>
  | NoReport;

/** What one run over the contract's acceptance files showed. */
export type LoadRun =
  | Readonly<{ kind: "loaded" }>
  | Failure
  | Readonly<{ kind: "unread"; reason: string }>;

/** What a run over other tests of the repository showed, with the contract's own taken away. */
export type ControlRun = CollectionRun | Readonly<{ kind: "no-controls" }>;

/** The run over the staged stubs. Only its silence leaves anything for a control to answer. */
export type StubbedRun = Exclude<LoadRun, NoReport> | (NoReport & Readonly<{ control: () => Promise<ControlRun> }>);

/** Whether the revised acceptance tests load. `broken` names each fault in the runner's words. */
export type RevisionCollection =
  | Readonly<{ kind: "loads" }>
  | Readonly<{ kind: "broken"; faults: NonEmpty<string> }>
  | Readonly<{ kind: "untold"; reason: string }>;

/** The try over the contract's stubs, or why there are none to stage. */
export type StubbedTry =
  | Readonly<{ kind: "staged"; run: () => Promise<StubbedRun> }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

/**
 * The stubs to put in the copy: at each file the engine once `wrote` as a stub
 * of this contract, and at each that does not exist. A file someone else wrote
 * was there when the tests first loaded, so it stays.
 */
export const stubsToStage = <T extends Readonly<{ path: string }>>(stubs: readonly T[], wrote: readonly string[], existing: readonly string[]): readonly T[] =>
  stubs.filter(({ path }) => wrote.some((written) => samePlanPath(written, path)) || !existing.includes(path));

const unread = (reason: string): LoadRun => Object.freeze({ kind: "unread", reason });

/**
 * One runner execution over the acceptance `files`. A class-level error is a
 * file that loaded: its class was found and failed while it was set up.
 */
export function readLoadRun(run: MatrixTestRun, files: NonEmpty<string>, ends: readonly string[]): LoadRun {
  return match(run)
    .with({ kind: "exited", signal: null, report: { kind: "missing" } }, (): LoadRun => Object.freeze({ kind: "no-report", ends }))
    .with({ kind: "exited", report: { kind: "produced" } }, ({ report }): LoadRun => {
      const entries = (reportedTestcases(readTestReport(report.bytes)) ?? []).flatMap((entry) => {
        const file = attributeReportedFile(files, entry.file, report.runRoot);
        return entry.kind === "collection-error" && file !== null ? [Object.freeze({ file, exception: reportedException(entry.failure) })] : [];
      });
      const notLoaded = nonEmpty(entries);
      return notLoaded === null ? everyFileNamed(run, files, ends) : Object.freeze({ kind: "not-loaded", files: notLoaded });
    })
    .with({ kind: P.union("spawn-failed", "timed-out", "out-of-memory", "exited") }, () => everyFileNamed(run, files, ends))
    .exhaustive();
}

/** A run that reports no load failure shows that a file loads only by naming it. */
function everyFileNamed(run: MatrixTestRun, files: NonEmpty<string>, ends: readonly string[]): LoadRun {
  const seen = readCollectionRun(run, files);
  if (seen.kind === "unread") return unread(seen.reason);
  const leftOut = nonEmpty(files.filter((file) => !seen.named.includes(file)));
  return Object.freeze(leftOut === null ? { kind: "loaded" } : { kind: "left-out", files: leftOut, ends });
}

const faultOf = ({ file, exception }: UnloadedFile): string => `'${file}' does not load: ${exception}`;

const silence = (ends: readonly string[]): string => ["the runner ends without a report", ...ends].join("; ");

/** Why a run shows no loaded contract, for the operator. */
const describeFailure = (run: Failure): string => match(run)
  .with({ kind: "not-loaded" }, ({ files }) => files.map(faultOf).join("; "))
  .with({ kind: "left-out" }, ({ files, ends }) => [`the runner's report says nothing of ${files.join(", ")}`, ...ends].join("; "))
  .with({ kind: "no-report" }, ({ ends }) => silence(ends))
  .exhaustive();

const LOADS: RevisionCollection = Object.freeze({ kind: "loads" });
const broken = (...faults: NonEmpty<string>): RevisionCollection => Object.freeze({ kind: "broken", faults });
const untold = (reason: string): RevisionCollection => Object.freeze({ kind: "untold", reason });

/** Whose fault a runner's silence over the stubs is: the tests', only when it names another test without them. */
function judgeSilence(ends: readonly string[], control: ControlRun): RevisionCollection {
  const unsettled = (why: string): RevisionCollection => untold(`${silence(ends)}, and without its acceptance tests ${why}`);
  return match(control)
    .with({ kind: "no-controls" }, () => unsettled("the repository holds no other test to show that the runner works"))
    .with({ kind: "unread" }, ({ reason }) => unsettled(reason))
    .with({ kind: "read" }, ({ named }) => named.length === 0
      ? unsettled("the runner names no other test either")
      : broken(`${silence(ends)}, and with one once its acceptance tests are taken away`))
    .exhaustive();
}

/** Judge the revised acceptance tests by at most three runs, each made only when the one before does not settle it. */
export async function observeRevisionCollection(asItIs: () => Promise<LoadRun>, stubbed: StubbedTry): Promise<RevisionCollection> {
  const today = await asItIs();
  if (today.kind === "loaded") return LOADS;
  if (today.kind === "unread") return untold(today.reason);
  const unsettled = (why: string): RevisionCollection => untold(`${describeFailure(today)}. That may be its claimants' code, and ${why}`);
  if (stubbed.kind === "unavailable") return unsettled(`Loom cannot try it over stubs: ${stubbed.reason}`);
  return match(await stubbed.run())
    .with({ kind: "loaded" }, () => LOADS)
    .with({ kind: "not-loaded" }, ({ files: [first, ...rest] }) => broken(faultOf(first), ...rest.map(faultOf)))
    .with({ kind: "unread" }, ({ reason }) => unsettled(`the try over stubs told nothing: ${reason}`))
    .with({ kind: "left-out" }, (failure) => unsettled(`over stubs ${describeFailure(failure)}`))
    .with({ kind: "no-report" }, async ({ ends, control }) => judgeSilence(ends, await control()))
    .exhaustive();
}
