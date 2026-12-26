/**
 * Whether the acceptance tests of a revised contract still load (loom#376,
 * ADR-0184). A Contract Revision freezes what the operator wrote; a file the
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
 * reports again once they are gone (`control`).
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
import { readCollectionRun } from "./test-collection";

/** One acceptance file the runner could not load, and the exception it reports. */
export type UnloadedFile = Readonly<{ file: string; exception: string }>;

/** What one run over the contract's acceptance files showed. */
export type LoadRun =
  | Readonly<{ kind: "loaded" }>
  | Readonly<{ kind: "not-loaded"; files: NonEmpty<UnloadedFile> }>
  /** The runner ended without a report; `ends` is how its output ends. */
  | Readonly<{ kind: "no-report"; ends: readonly string[] }>
  | Readonly<{ kind: "unread"; reason: string }>;

/** Whether the revised acceptance tests load. `broken` names each fault in the runner's words. */
export type RevisionCollection =
  | Readonly<{ kind: "loads" }>
  | Readonly<{ kind: "broken"; faults: NonEmpty<string> }>
  | Readonly<{ kind: "untold"; reason: string }>;

/** The tries that need the contract's stubs, or why there are none to stage. */
export type StubbedTries =
  | Readonly<{
      kind: "staged";
      run: () => Promise<LoadRun>;
      /** Why nothing shows that the runner reports without the contract's tests, or null when it does. */
      control: () => Promise<string | null>;
    }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

const unread = (reason: string): LoadRun => Object.freeze({ kind: "unread", reason });

/**
 * One runner execution over the acceptance `files`. A class-level error is a
 * file that loaded: its class was found and failed while it was set up.
 */
export function readLoadRun(run: MatrixTestRun, files: readonly string[], ends: readonly string[]): LoadRun {
  return match(run)
    .with({ kind: "exited", signal: null, report: { kind: "missing" } }, (): LoadRun => Object.freeze({ kind: "no-report", ends }))
    .with({ kind: "exited", report: { kind: "produced" } }, ({ report }): LoadRun => {
      const entries = (reportedTestcases(readTestReport(report.bytes)) ?? []).flatMap((entry) => {
        const file = attributeReportedFile(files, entry.file, report.runRoot);
        return entry.kind === "collection-error" && file !== null ? [Object.freeze({ file, exception: reportedException(entry.failure) })] : [];
      });
      const notLoaded = nonEmpty(entries);
      return notLoaded === null ? everyFileNamed(run, files) : Object.freeze({ kind: "not-loaded", files: notLoaded });
    })
    .with({ kind: P.union("spawn-failed", "timed-out", "out-of-memory", "exited") }, () => everyFileNamed(run, files))
    .exhaustive();
}

/** A run that reports no load failure shows that a file loads only by naming it. */
function everyFileNamed(run: MatrixTestRun, files: readonly string[]): LoadRun {
  const seen = readCollectionRun(run, files);
  if (seen.kind === "unread") return unread(seen.reason);
  const unnamed = files.filter((file) => !seen.named.includes(file));
  return unnamed.length === 0 ? Object.freeze({ kind: "loaded" }) : unread(`the runner's report says nothing of ${unnamed.join(", ")}`);
}

const faultOf = ({ file, exception }: UnloadedFile): string => `'${file}' does not load: ${exception}`;

const silence = (ends: readonly string[]): string => ["the runner ends without a report", ...ends].join("; ");

/** Why a run shows no loaded contract, for the operator. */
const describeFailure = (run: Extract<LoadRun, { kind: "not-loaded" | "no-report" }>): string =>
  run.kind === "not-loaded" ? run.files.map(faultOf).join("; ") : silence(run.ends);

const LOADS: RevisionCollection = Object.freeze({ kind: "loads" });
const broken = (...faults: NonEmpty<string>): RevisionCollection => Object.freeze({ kind: "broken", faults });
const untold = (reason: string): RevisionCollection => Object.freeze({ kind: "untold", reason });

/** Judge the revised acceptance tests by at most three runs, each made only when the one before does not settle it. */
export async function observeRevisionCollection(asItIs: () => Promise<LoadRun>, stubbed: StubbedTries): Promise<RevisionCollection> {
  const today = await asItIs();
  if (today.kind === "loaded") return LOADS;
  if (today.kind === "unread") return untold(today.reason);
  if (stubbed.kind === "unavailable") {
    return untold(`${describeFailure(today)}. That may be its claimants' code, and Loom cannot try it over stubs: ${stubbed.reason}`);
  }
  const alone = await stubbed.run();
  return match(alone)
    .with({ kind: "loaded" }, () => LOADS)
    .with({ kind: "unread" }, ({ reason }) => untold(reason))
    .with({ kind: "not-loaded" }, ({ files: [first, ...rest] }) => broken(faultOf(first), ...rest.map(faultOf)))
    .with({ kind: "no-report" }, async ({ ends }): Promise<RevisionCollection> => {
      const failing = await stubbed.control();
      return failing === null
        ? broken(`${silence(ends)}, and with one once its acceptance tests are taken away`)
        : untold(`${silence(ends)}, and without its acceptance tests ${failing}`);
    })
    .exhaustive();
}
