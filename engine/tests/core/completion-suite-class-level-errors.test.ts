/**
 * Surefire class-level errors in the completion suite (loom#280, ADR-0111):
 * - `classLevelErrorsOf` keeps each class that failed outside any one test,
 *   with its exception, as structured data, from one check's parsed report;
 * - `withClassLevelErrors` turns any rejection but an `authority` one into an
 *   `infrastructure` rejection when a report holds one, keeping every failure
 *   already decided beside it, so `publicationSlotOf` never publishes it and
 *   a retry at the same workspace runs the suite again;
 * - `classLevelErrorLines` renders each error under its check, through the
 *   one sentence every reader names a class-level error by.
 *
 * Pure: every value is plain data or the production report parser's output.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  classLevelErrorLines,
  classLevelErrorsOf,
  parseCompletionCheckId,
  publicationSlotOf,
  rejectionFailures,
  withClassLevelErrors,
  type ClassLevelErrorFailure,
  type CompletionSemanticFailure,
  type OwnerUndecidedFailure,
  type RejectedCompletionSuite,
} from "../../src/core/completion-suite";
import { readTestReport, reportTestcases, type ClassLevelError } from "../../src/core/structured-test-report";
import { value } from "../fixtures/parse-result";

const MAVEN = value(parseCompletionCheckId("project:maven-verify"));
const OTHER = value(parseCompletionCheckId("project:gradle-check"));

const surefire = (name: string) =>
  reportTestcases(readTestReport(new Uint8Array(readFileSync(join(__dirname, "..", "fixtures", "junit", name)))));

const READER_IT: ClassLevelError = {
  file: "dk.secondbrand.alertbridge.infra.oracle.HibertableProcessMonitorReaderIT",
  exception: "org.testcontainers.containers.ContainerLaunchException: Container startup failed for image gvenzl/oracle-free:23-slim-faststart",
};
const READER_IT_LINE = "dk.secondbrand.alertbridge.infra.oracle.HibertableProcessMonitorReaderIT failed outside any one test (a class-level error): " +
  "org.testcontainers.containers.ContainerLaunchException: Container startup failed for image gvenzl/oracle-free:23-slim-faststart";

const classLevel: ClassLevelErrorFailure = { kind: "class-level-error", checkId: MAVEN, errors: [READER_IT] };
const nonZeroExit: CompletionSemanticFailure = { kind: "non-zero-exit", checkId: MAVEN, exitCode: 1 };
const ownerUndecided: OwnerUndecidedFailure = {
  kind: "owner-verification-infrastructure",
  checkId: OTHER,
  failures: [{ kind: "infrastructure", invariant: null, failure: { kind: "worktree-failed", detail: "git worktree add failed" } }],
};

const REJECTIONS: Readonly<Record<RejectedCompletionSuite["cause"], RejectedCompletionSuite>> = {
  authority: { kind: "rejected", cause: "authority", authorityFailures: [{ kind: "acceptance-expectation-mismatch" }] },
  infrastructure: {
    kind: "rejected",
    cause: "infrastructure",
    infrastructureFailures: [{ kind: "incomplete-process-observation", checkId: OTHER }],
    ownerUndecided: null,
    semanticFailures: [nonZeroExit],
    acceptance: { kind: "unjudged", suspects: [MAVEN] },
  },
  "owner-undecided": { kind: "rejected", cause: "owner-undecided", ownerUndecided },
  semantic: { kind: "rejected", cause: "semantic", semanticFailures: [nonZeroExit], ownerUndecided: null },
};

describe("classLevelErrorsOf", () => {
  it("loom#280: names the class and its exception from the real Surefire class-level entry", () => {
    expect(classLevelErrorsOf(MAVEN, surefire("surefire-class-level-error.xml"))).toEqual(classLevel);
  });

  it("is null for a report with no class-level error: a zero-test entry is none, nor is an unparseable report", () => {
    expect(classLevelErrorsOf(MAVEN, surefire("surefire-zero-test-fixture.xml"))).toBeNull();
    expect(classLevelErrorsOf(MAVEN, reportTestcases(readTestReport(new TextEncoder().encode("not a report"))))).toBeNull();
  });
});

describe("withClassLevelErrors", () => {
  it("leaves every rejection unchanged when no report holds a class-level error", () => {
    for (const rejection of Object.values(REJECTIONS)) expect(withClassLevelErrors(rejection, [])).toBe(rejection);
  });

  it("never reclassifies an authority rejection: the result is not the authorized one", () => {
    expect(withClassLevelErrors(REJECTIONS.authority, [classLevel])).toBe(REJECTIONS.authority);
  });

  it("loom#280: a semantic rejection beside a class-level error is infrastructure, unpublished, its decided failures kept", () => {
    const reclassified = withClassLevelErrors(REJECTIONS.semantic, [classLevel]);
    expect(reclassified).toEqual({
      kind: "rejected",
      cause: "infrastructure",
      infrastructureFailures: [classLevel],
      ownerUndecided: null,
      semanticFailures: [nonZeroExit],
      acceptance: { kind: "judged" },
    });
    expect(publicationSlotOf(REJECTIONS.semantic)).toBe("result-slot");
    expect(publicationSlotOf(reclassified)).toBe("none");
    expect(classLevelErrorLines(reclassified)).toEqual([`project:maven-verify: ${READER_IT_LINE}`]);
  });

  it("adds class-level errors after an infrastructure rejection's own failures, and keeps an unjudged acceptance and an undecided owner check", () => {
    expect(withClassLevelErrors(REJECTIONS.infrastructure, [classLevel])).toMatchObject({
      cause: "infrastructure",
      infrastructureFailures: [{ kind: "incomplete-process-observation" }, classLevel],
      semanticFailures: [nonZeroExit],
      acceptance: { kind: "unjudged", suspects: [MAVEN] },
    });
    expect(withClassLevelErrors(REJECTIONS["owner-undecided"], [classLevel])).toEqual({
      kind: "rejected",
      cause: "infrastructure",
      infrastructureFailures: [classLevel],
      ownerUndecided,
      semanticFailures: [],
      acceptance: { kind: "judged" },
    });
  });

  it("property: with any class-level error, a non-authority rejection is never published and loses no failure", () => {
    const causes = fc.constantFrom("infrastructure", "owner-undecided", "semantic") as fc.Arbitrary<Exclude<RejectedCompletionSuite["cause"], "authority">>;
    const classLevelError = fc.record({ file: fc.string({ minLength: 1 }), exception: fc.string({ minLength: 1 }) });
    const errors = fc.tuple(classLevelError, fc.array(classLevelError, { maxLength: 3 })).map(([first, rest]): ClassLevelErrorFailure =>
      ({ kind: "class-level-error", checkId: MAVEN, errors: [first, ...rest] }));
    fc.assert(fc.property(causes, fc.array(errors, { minLength: 1, maxLength: 3 }), (cause, classLevelErrors) => {
      const rejection = REJECTIONS[cause];
      const reclassified = withClassLevelErrors(rejection, classLevelErrors);
      expect(publicationSlotOf(reclassified)).toBe("none");
      const before = rejectionFailures(rejection);
      const after = rejectionFailures(reclassified);
      expect(after.semantic).toEqual(before.semantic);
      expect(after.infrastructure).toEqual([
        ...before.infrastructure.filter((failure) => failure.kind !== "owner-verification-infrastructure"),
        ...classLevelErrors,
        ...before.infrastructure.filter((failure) => failure.kind === "owner-verification-infrastructure"),
      ]);
      expect(classLevelErrorLines(reclassified)).toEqual(classLevelErrors.flatMap(({ errors: listed }) =>
        listed.map(({ file, exception }) => `project:maven-verify: ${file} failed outside any one test (a class-level error): ${exception}`)));
    }));
  });
});
