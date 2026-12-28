/**
 * May-Change Files (loom#366, ADR-0174): the stored field, and what the Proof
 * makes of a marked file. The decompose parse is pinned in
 * `decompose-payload.test.ts`, the re-scope in `task-rescope.test.ts`.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { mayChangeFiles, mayChangeFilesField, mayChangeProblem, mayStayUnchanged, parseStoredMayChangeFiles } from "../../src/core/may-change-files";
import { derivePendingTaskProof, evaluateTaskProof, parseProofObligation, parseTaskProof } from "../../src/core/proof-obligations";
import type { ConformanceViolation } from "../../src/core/skeleton/types";
import { taskArtifactScope } from "../../src/core/task-artifact-expectation";
import { trustedPassEvidence } from "../fixtures/task-lifecycle";

const LABEL = "Task T38";
const path = fc.stringMatching(/^[a-z]{1,6}(\/[a-z]{1,6}){0,2}\.ts$/);
/** A file list and some, never all, of its paths, in file_list order: a declaration as it is stored. */
const listAndMarked = fc.uniqueArray(path, { minLength: 1, maxLength: 8 })
  .chain((files) => fc.tuple(fc.constant(files), fc.subarray(files, { maxLength: files.length - 1 })));

describe("the stored field", () => {
  it("round-trips every declaration through the field a Task record carries", () => {
    fc.assert(fc.property(listAndMarked, ([fileList, mayChange]) => {
      const field = mayChangeFilesField(mayChange);
      expect(parseStoredMayChangeFiles(field.may_change_files, LABEL, { fileList, deleted: [] })).toEqual({
        ok: true, value: mayChange.length === 0 ? undefined : mayChange,
      });
      expect(mayChangeFiles(field)).toEqual(mayChange);
    }));
  });

  it("writes no field for none, so a Task without one stores as it did before", () => {
    expect(mayChangeFilesField([])).toEqual({});
    expect(mayChangeFiles({})).toEqual([]);
    expect(mayChangeProblem({ fileList: [], deleted: [] }, [])).toBeNull();
  });
});

const POLICY = { regression: { kind: "required" }, newTests: { kind: "waived", reason: "existing-tests-sufficient" } } as const;
const proofInput = (files: readonly string[], mayChange: readonly string[]) => ({
  verificationPolicy: POLICY, declaredArtifacts: files,
  ...taskArtifactScope({ agent: "code-implementer-agent", may_change_files: mayChange }, null),
});
const settled = (files: readonly string[], mayChange: readonly string[], changed: readonly string[]) =>
  evaluateTaskProof(proofInput(files, mayChange), trustedPassEvidence(changed, { newTestsWritten: false }));

describe("the Proof of a Task with May-Change Files", () => {
  it("is satisfied exactly when every file that owes a change changed, whichever others did", () => {
    const cases = listAndMarked.chain(([files, marked]) => fc.tuple(fc.constant(files), fc.constant(marked), fc.subarray(files)));
    fc.assert(fc.property(cases, ([files, marked, changed]) => {
      const proof = settled(files, marked, changed);
      const missing = files.filter((file) => !marked.includes(file) && !changed.includes(file));
      expect(proof.state === "failed" ? proof.failures : []).toEqual(missing.map((artifact) => ({ kind: "declared-artifact-not-changed", artifact })));
      expect(parseTaskProof(JSON.parse(JSON.stringify(proof)))).toEqual({ ok: true, value: proof });
    }));
  });

  it("says why an unchanged marked file is no failure, and nothing of a changed one", () => {
    const evidenceOf = (changed: readonly string[]) => settled(["src/a.ts", "src/b.ts"], ["src/b.ts"], changed).results
      .flatMap((result) => result.state === "satisfied" && result.evidence.kind === "declared-artifact-changed" ? [result.evidence] : []);
    expect(evidenceOf(["src/a.ts"])).toEqual([
      { kind: "declared-artifact-changed", artifact: "src/a.ts" },
      { kind: "declared-artifact-changed", artifact: "src/b.ts", basis: { kind: "may-stay-unchanged" } },
    ]);
    expect(evidenceOf(["src/a.ts", "src/b.ts"])[1]).toEqual({ kind: "declared-artifact-changed", artifact: "src/b.ts" });
  });

  it("still fails a marked file that breaks its Acceptance Contract, unchanged or not", () => {
    const violation: ConformanceViolation = { subject: "run", reason: "still-unimplemented", remedy: null };
    for (const changed of [["src/a.ts"], ["src/a.ts", "src/b.ts"]]) {
      const proof = evaluateTaskProof(proofInput(["src/a.ts", "src/b.ts"], ["src/b.ts"]), {
        ...trustedPassEvidence(changed, { newTestsWritten: false }),
        contractTask: { conformance: { kind: "judged", violations: new Map([["src/b.ts", [violation]]]) }, heldForFreeze: [] },
      });
      expect(proof.state === "failed" ? proof.failures : []).toEqual([
        { kind: "declared-artifact-contract-violated", artifact: "src/b.ts", violations: [violation] },
      ]);
    }
  });

  it("names the files it excuses, and none for a Proof of another scope", () => {
    expect(mayStayUnchanged(derivePendingTaskProof(proofInput(["src/a.ts", "src/b.ts"], ["src/b.ts"])).obligations)).toEqual(["src/b.ts"]);
    const attested = derivePendingTaskProof({ verificationPolicy: POLICY, declaredArtifacts: ["src/a.ts"], declaredArtifactExpectation: "attested" });
    expect(mayStayUnchanged(attested.obligations)).toEqual([]);
  });

  it("derives the same obligations as before for a Task that marks none", () => {
    expect(JSON.stringify(derivePendingTaskProof(proofInput(["src/a.ts"], [])))).not.toContain("mayStayUnchanged");
  });

  it("ignores the mark where another scope judges the files: a Test-File Task and an attesting one", () => {
    const task = { agent: "code-implementer-agent", may_change_files: ["src/a.test.ts"] };
    expect(taskArtifactScope(task, ["src/a.test.ts"])).toEqual({ proofScope: { kind: "test-file-task", testFiles: ["src/a.test.ts"] } });
    expect(taskArtifactScope({ ...task, implementation_attestation: true }, null)).toEqual({ declaredArtifactExpectation: "attested" });
  });
});

describe("a stored Proof cannot excuse a file the Task owes a change to", () => {
  const stored = (): { obligations: Record<string, unknown>[]; results: { obligation: Record<string, unknown> }[] } =>
    JSON.parse(JSON.stringify(settled(["src/a.ts", "src/b.ts"], ["src/b.ts"], ["src/a.ts"])));
  const at = (proof: ReturnType<typeof stored>) => proof.obligations.findIndex(({ artifact }) => artifact === "src/b.ts");
  const errorsOf = (proof: unknown): string => {
    const parsed = parseTaskProof(proof);
    return parsed.ok ? "" : parsed.errors.join("\n");
  };

  it("refuses the basis when neither the obligation nor its result carries the mark", () => {
    const proof = stored();
    delete proof.obligations[at(proof)]?.mayStayUnchanged;
    delete proof.results[at(proof)]?.obligation.mayStayUnchanged;
    expect(errorsOf(proof)).toContain("evidence.basis may-stay-unchanged needs an obligation marked mayStayUnchanged");
  });

  it("refuses a mark on the result its obligation does not carry, and the reverse", () => {
    const onlyResult = stored();
    delete onlyResult.obligations[at(onlyResult)]?.mayStayUnchanged;
    const onlyObligation = stored();
    delete onlyObligation.results[at(onlyObligation)]?.obligation.mayStayUnchanged;
    for (const proof of [onlyResult, onlyObligation]) expect(errorsOf(proof)).toContain("obligation.mayStayUnchanged must equal its obligation's");
  });

  it("reads the mark only as true", () => {
    const obligation = { kind: "declared-artifact-changed", artifact: "src/a.ts" };
    expect(parseProofObligation({ ...obligation, mayStayUnchanged: true })).toEqual({ ok: true, value: { ...obligation, mayStayUnchanged: true } });
    expect(parseProofObligation({ ...obligation, mayStayUnchanged: false })).toMatchObject({ ok: false });
    expect(parseProofObligation({ kind: "declared-artifact-attested", artifact: "src/a.ts", mayStayUnchanged: true })).toMatchObject({ ok: false });
  });

  it.each(["declared-artifact-changed", "declared-artifact-attested"])("reads %s only with the file it is about", (kind) => {
    expect(parseProofObligation({ kind, artifact: "src/a.ts" })).toEqual({ ok: true, value: { kind, artifact: "src/a.ts" } });
    expect(parseProofObligation({ kind, artifact: "" }, "obligations[0]"))
      .toEqual({ ok: false, errors: [expect.stringContaining("obligations[0].artifact")] });
  });
});
