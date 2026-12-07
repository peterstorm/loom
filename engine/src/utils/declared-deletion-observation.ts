/**
 * Shell: which of a Task's Declared Deletions (ADR-0134) are gone from the
 * repository, observed when a run is judged, and the Task's files as a judged
 * run reads them.
 *
 * A deletion counts only when the declaration and the observation agree: a
 * declared test file still on disk is still one its runs must pass, and an
 * undeclared absent test file still fails. The observation fails closed under
 * the one absence rule (`file-absence.ts`): only "no such path" reads as gone,
 * and any other refusal makes the whole observation unavailable, so an
 * unreadable test file can never pass for a deleted one.
 *
 * `lstat`, not `stat` or `access`: a dangling symlink at a declared path is
 * still a tracked file, not a deletion.
 *
 * This module is the only minter of `ObservedAbsent`. Settlement and the
 * in-flight I6 feedback both classify through `observeTaskFiles`, so the
 * feedback sees exactly the test files settlement will judge; each maps an
 * unavailable observation to its own outcome.
 */

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { declaredDeletions, type ObservedAbsent } from "../core/declared-deletions";
import type { TestFileClassification } from "../core/red-then-green-types";
import { classifyTaskFiles, type ClassifiedTask, type FrozenTestFiles } from "../core/test-file-classification";
import { describeCause } from "./describe-cause";
import { isAbsence } from "./file-absence";

export type DeclaredDeletionObservation =
  /** The declared deletions observed absent, in declaration order. */
  | Readonly<{ ok: true; absent: ObservedAbsent }>
  /** Why one declared path's presence could not be observed. */
  | Readonly<{ ok: false; error: string }>;

/** The one place an observation becomes `ObservedAbsent`. */
const observedAbsent = (paths: readonly string[]): ObservedAbsent =>
  Object.freeze({ kind: "observed-absent", paths: Object.freeze([...paths]) }) as ObservedAbsent;

const NOTHING_DECLARED: DeclaredDeletionObservation = Object.freeze({ ok: true, absent: observedAbsent([]) });

/**
 * The declared deletions under `repositoryRoot` that are gone. Declaring none
 * observes nothing. Never throws.
 */
export function observeDeclaredDeletions(repositoryRoot: string, deleted: readonly string[]): DeclaredDeletionObservation {
  if (deleted.length === 0) return NOTHING_DECLARED;
  const absent: string[] = [];
  for (const path of deleted) {
    try {
      lstatSync(join(repositoryRoot, path));
    } catch (cause) {
      if (!isAbsence(cause)) {
        return Object.freeze({ ok: false, error: `Declared Deletion ${path} could not be observed: ${describeCause(cause)}` });
      }
      absent.push(path);
    }
  }
  return Object.freeze({ ok: true, absent: observedAbsent(absent) });
}

export type ObservedTaskFiles =
  | Readonly<{ ok: true; classification: TestFileClassification }>
  /** A Declared Deletion's presence could not be observed: nothing can be judged. */
  | Readonly<{ ok: false; error: string }>;

/**
 * `task`'s files as a judged run reads them: its Declared Deletions observed
 * under `repositoryRoot`, and only the absent ones read as gone. Never throws.
 */
export function observeTaskFiles(repositoryRoot: string, task: ClassifiedTask, testFiles: FrozenTestFiles): ObservedTaskFiles {
  const gone = observeDeclaredDeletions(repositoryRoot, declaredDeletions(task));
  return gone.ok
    ? Object.freeze({ ok: true, classification: classifyTaskFiles(task.file_list ?? [], testFiles, task.artifact_baseline, gone.absent) })
    : gone;
}
