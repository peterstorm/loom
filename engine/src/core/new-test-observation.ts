/**
 * What a Task's new tests are, decided from the run where the run can answer
 * (ADR-0112, loom#281).
 *
 * The `new-tests` Proof Obligation used to be decided from source text alone:
 * added lines carrying `@Test`, `@Property` or `@ParameterizedTest`. Every
 * test-defining declaration that list did not name (jqwik `@Example`, JUnit
 * `@RepeatedTest`, `@TestFactory`, `@TestTemplate`, a project's own
 * meta-annotation) cost a semantic attempt. Two rules replace it:
 *
 * 1. **The run, where it can answer.** A file the Task created has no
 *    testcase at its baseline, so every testcase a trusted run executed from
 *    it is new. `runObservedNewTestFiles` reads that from the attempt epoch's
 *    ledger: the same trusted green the test-files-pass judge requires
 *    (`judgeTestFilesPass`, ADR-0106), after the epoch's last write to the
 *    file. It reads no declaration, so it holds for any runner whose
 *    structured report names the file in a form `attributeReportedFile` maps
 *    to it (Surefire and Gradle by JVM class; Vitest, Bun and Mocha by path),
 *    whatever declared the tests.
 * 2. **Source text, where it cannot.** A test file that existed at the
 *    baseline has testcases the engine never observed (no run of the baseline
 *    bytes exists, and a TestRun fact records per-file counts, not testcase
 *    identities), so its new tests are still read from the diff. For the JVM
 *    that reading takes every JUnit Platform and jqwik test-defining
 *    annotation (`JVM_TEST_ANNOTATIONS`) plus every annotation the repository
 *    meta-annotates with one of them (`testDefiningJvmAnnotations`).
 *
 * Pure.
 */

import type { Evidence } from "../machine/types";
import { attributedResults } from "./red-then-green";
import type { RunRef } from "./red-then-green-types";
import { judgeTestFilesPass } from "./test-files-pass";
import type { TestEvidencePolicy } from "./test-evidence-policy";

// --- Rule 1: the run ---

/**
 * The attempt epoch's ledger as new-test observation reads it: its ordered
 * events, the repository root reported paths are made relative to, and the
 * TaskGraph's test-evidence policy (`admitsTestRun`), the one admission rule
 * I6 and test-files-pass read too.
 */
export type NewTestRunEvidence = Readonly<{
  events: readonly Evidence[];
  repositoryRoot: string;
  policy: TestEvidencePolicy;
}>;

/** A created file a trusted run observed new testcases in: how many ran and passed, and in which run. */
export type RunObservedTestFile = Readonly<{ file: string; ran: number; run: RunRef }>;

type TestRunFact = Extract<Evidence, { kind: "TestRun" }>;

/** How many of `file`'s testcases ran (not skipped) in one TestRun fact the judge found green for it. */
function ranTestcases(run: TestRunFact, file: string, repositoryRoot: string): number {
  const results = attributedResults(run, [file], repositoryRoot)?.get(file) ?? [];
  return results.reduce((sum, { executed, skipped }) => sum + executed - skipped, 0);
}

/**
 * The created files whose testcases a trusted run observed, in `createdFiles`
 * order. A file is observed by the first qualifying run after the epoch's last
 * write to it that collected it, ran at least one of its testcases, failed
 * none, and exited 0: `judgeTestFilesPass` over that one file. Every testcase
 * of a created file is new, so `ran` counts them all.
 *
 * `createdFiles` must be files absent at the Task's baseline: a file that
 * existed there may hold only old testcases, which a run cannot tell apart.
 */
export function runObservedNewTestFiles(
  events: readonly Evidence[],
  createdFiles: readonly string[],
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): readonly RunObservedTestFile[] {
  return Object.freeze(createdFiles.flatMap((file) => {
    const observation = judgeTestFilesPass(events, [file], repositoryRoot, false, policy);
    if (observation.kind !== "passed") return [];
    const fact = events[observation.run.index];
    if (fact?.kind !== "TestRun") return [];
    return [Object.freeze({ file, ran: ranTestcases(fact, file, repositoryRoot), run: observation.run })];
  }));
}

// --- Rule 2: JVM test-defining annotations ---

/**
 * Every annotation a JUnit Platform engine discovers a test by, by simple
 * name. JUnit Jupiter: `@Test`, `@ParameterizedTest`, `@RepeatedTest`,
 * `@TestFactory`, `@TestTemplate`. JUnit 4 and TestNG: `@Test`, `@Theory`.
 * jqwik: `@Property`, `@Example`. JUnit Pioneer: `@CartesianTest`,
 * `@RetryingTest`. Jazzer: `@FuzzTest`. ArchUnit: `@ArchTest`. The JUnit
 * Platform's own `@Testable`, which an engine puts on its test annotations so
 * tools find them.
 */
export const JVM_TEST_ANNOTATIONS: ReadonlySet<string> = Object.freeze(new Set([
  "Test", "ParameterizedTest", "RepeatedTest", "TestFactory", "TestTemplate",
  "Theory",
  "Property", "Example",
  "CartesianTest", "RetryingTest",
  "FuzzTest",
  "ArchTest",
  "Testable",
]));

/** One JVM source file that may declare annotation types. */
export type JvmAnnotationSource = Readonly<{ path: string; content: string }>;

/**
 * Java source with every comment removed and every string, text block and
 * character literal emptied, so no annotation is read out of prose or data.
 * Structure (`@`, parentheses, braces, semicolons) is kept.
 */
function projectJavaSource(content: string): string {
  let code = "";
  let index = 0;
  while (index < content.length) {
    if (content.startsWith("//", index)) {
      const end = content.indexOf("\n", index);
      index = end === -1 ? content.length : end;
      continue;
    }
    if (content.startsWith("/*", index)) {
      const end = content.indexOf("*/", index + 2);
      index = end === -1 ? content.length : end + 2;
      code += " ";
      continue;
    }
    const quote = content.startsWith('"""', index) ? '"""' : content[index] === '"' || content[index] === "'" ? content[index] : null;
    if (quote === null) {
      code += content[index];
      index += 1;
      continue;
    }
    index += quote.length;
    while (index < content.length && !content.startsWith(quote, index)) index += content[index] === "\\" ? 2 : 1;
    index += quote.length;
    code += `${quote[0]}${quote[0]}`;
  }
  return code;
}

const ANNOTATION = /@\s*((?:[A-Za-z_$][\w$]*\s*\.\s*)*)([A-Za-z_$][\w$]*)/g;

/** The simple names of the annotations in a projected code fragment, `@interface` excluded. */
export function annotationNamesIn(code: string): readonly string[] {
  return [...code.matchAll(ANNOTATION)].map((match) => match[2]).filter((name) => name !== "interface");
}

type AnnotationDeclaration = Readonly<{ name: string; metaAnnotations: readonly string[] }>;

const DECLARATION_TAIL = /@\s*interface\s+([A-Za-z_$][\w$]*)\s*$/;

/**
 * Every annotation type a Java source declares, with the annotations applied
 * to it. A declaration's header runs from the last `;`, `{` or `}` outside
 * parentheses (an array value such as `@Target({...})` holds braces) to the
 * `{` that opens its body, so nested annotation types are found too.
 */
function annotationDeclarations(content: string): readonly AnnotationDeclaration[] {
  const code = projectJavaSource(content);
  const declarations: AnnotationDeclaration[] = [];
  let depth = 0;
  let headerStart = 0;
  for (let index = 0; index < code.length; index += 1) {
    const char = code[index];
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (char === ";" || char === "{" || char === "}")) {
      const header = code.slice(headerStart, index);
      const declared = char === "{" ? DECLARATION_TAIL.exec(header) : null;
      if (declared !== null) {
        declarations.push(Object.freeze({
          name: declared[1],
          metaAnnotations: Object.freeze(annotationNamesIn(header.slice(0, declared.index))),
        }));
      }
      headerStart = index + 1;
    }
  }
  return declarations;
}

/**
 * The JVM test-defining annotations, by simple name: `JVM_TEST_ANNOTATIONS`
 * and every annotation type `sources` declare that is meta-annotated,
 * directly or through other such types, with one of them (the JUnit Platform
 * finds a test through any depth of meta-annotation). Names are simple, so a
 * declaration in any package counts for every use of its name.
 */
export function testDefiningJvmAnnotations(sources: readonly JvmAnnotationSource[]): ReadonlySet<string> {
  const declarations = sources.flatMap(({ content }) => annotationDeclarations(content));
  const resolved = new Set(JVM_TEST_ANNOTATIONS);
  let grew = true;
  while (grew) {
    grew = false;
    for (const { name, metaAnnotations } of declarations) {
      if (resolved.has(name) || !metaAnnotations.some((meta) => resolved.has(meta))) continue;
      resolved.add(name);
      grew = true;
    }
  }
  return Object.freeze(resolved);
}
