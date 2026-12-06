/**
 * Decompose admission (ADR-0129): one judgement that names every defect of a
 * decompose answer together, and tells the engine's own failure (a plan it
 * cannot read, a repository it cannot scan) apart from the agent's.
 */

import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { admitDecomposition, renderAdmissionFailure, type AdmissionAuthority } from "../../../src/handlers/helpers/decompose-admission";
import { productionModelBindingDeps } from "../../../src/handlers/helpers/validate-model-bindings";
import { decompositionDigest } from "../../../src/core/decompose-capture";
import { DEFAULT_TEST_FILE_SUFFIXES } from "../../../src/core/test-file-classification";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { MISSING_DEPENDS_ON, singleTaskPayload } from "../../fixtures/decompose-capture";

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/** A Git repository holding `files`, its plan reading `planText`; the admission authority over it. */
function repository(planText: string, files: Readonly<Record<string, string>> = {}) {
  const root = canonicalTempDir("loom-admission-unit-");
  dirs.push(root);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const plan = join(root, "plan.md");
  writeFileSync(plan, planText);
  const authority: AdmissionAuthority = {
    state: { plan_file: plan, phase_artifacts: {} },
    testFileSuffixes: DEFAULT_TEST_FILE_SUFFIXES,
    projectRoot: root,
    bindingDeps: productionModelBindingDeps,
  };
  return { root, plan, authority };
}

const MODEL_FREE = "# Plan\n\nNo models.\n";

describe("admitDecomposition", () => {
  it("admits a payload meeting every obligation, bound to the digest of its value", () => {
    const { plan, authority } = repository(MODEL_FREE);
    const payload = singleTaskPayload(plan);
    const admission = admitDecomposition(payload, authority);
    expect(admission.kind).toBe("admitted");
    if (admission.kind === "admitted") {
      expect(admission.digest).toBe(decompositionDigest(payload));
      expect(admission.decompose.tasks.map(({ id }) => id)).toEqual(["T1"]);
    }
  });

  it("names the shape defects alone when the roster cannot be parsed, as one refusal", () => {
    const { plan, authority } = repository(MODEL_FREE);
    expect(admitDecomposition(singleTaskPayload(plan, {}), authority)).toEqual({ kind: "refused", defects: [MISSING_DEPENDS_ON] });
    expect(admitDecomposition([], authority)).toMatchObject({ kind: "refused" });
  });

  it("names a binding, a plan obligation and a pinning defect together", () => {
    const { plan, authority } = repository(
      "# Plan\n\n## Architectural Decisions\n\n### AD-1: One parser\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n",
      { "src/t1.ts": "export {};\n", "tests/t1.test.ts": "import \"../src/t1\";\n" },
    );
    const admission = admitDecomposition(singleTaskPayload(plan), authority);
    expect(admission.kind).toBe("refused");
    const text = admission.kind === "refused" ? renderAdmissionFailure(admission) : "";
    expect(text).toMatch(/^Decompose admission refused \(3 defects\):\n/u);
    expect(text).toContain("  - Executable-model binding: ");
    expect(text).toContain("LC-1");
    expect(text).toContain("  - Plan obligation unanswered: decision AD-1 (\"One parser\") has no ADR Task");
    expect(text).toContain("  - Task T1 declares 'src/t1.ts', which tests/t1.test.ts references");
  });

  it("binds to the run's recorded plan, not the payload's, so a payload cannot re-point it", () => {
    const { plan, authority } = repository("# Plan\n\n## Architectural Decisions\n\n### AD-1: One parser\n");
    const decoy = join(dirname(plan), "decoy.md");
    writeFileSync(decoy, MODEL_FREE);
    const admission = admitDecomposition({ ...singleTaskPayload(plan), plan_file: decoy }, authority);
    expect(admission).toMatchObject({ kind: "refused", defects: [expect.stringContaining("decision AD-1")] });
  });

  it("reports an unreadable plan as unavailable: the engine's failure, never a defect the agent could fix", () => {
    const { plan, authority } = repository(MODEL_FREE);
    const admission = admitDecomposition(singleTaskPayload(plan), {
      ...authority,
      bindingDeps: { ...productionModelBindingDeps, readPlan: () => ({ ok: false, error: "EACCES" }) },
    });
    expect(admission.kind).toBe("unavailable");
    expect(admission.kind === "unavailable" ? renderAdmissionFailure(admission) : "")
      .toMatch(/^Decompose admission unavailable: .*EACCES/u);
  });

  it("reports a repository it cannot scan as unavailable", () => {
    const { plan, authority } = repository(MODEL_FREE, { "tests/huge.test.ts": "x".repeat(4 * 1024 * 1024 + 1) });
    expect(admitDecomposition(singleTaskPayload(plan), authority)).toEqual({
      kind: "unavailable",
      cause: "pinning-test scan failed: test file tests/huge.test.ts is larger than 4194304 bytes and cannot be scanned",
    });
  });
});
