/**
 * The implementation brief one pending Task is dispatched with, rendered from
 * the real template and rule documents under the I6-era runner manifest, with
 * no plan, spec, contracts, notes or advisories: what the tests-only and
 * Test-File Task suites read the Verification Policy section from.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  renderImplementationBrief,
  RULE_DOCUMENTS,
  type ImplementationBriefInput,
  type RuleDocument,
} from "../../src/core/implementation-brief";
import { deriveTaskImplementationDispatch } from "../../src/core/task-implementation-dispatch";
import { IMPLEMENTATION_BRIEF_TEMPLATE } from "../../src/orchestration/implementation-brief";
import type { Task } from "../../src/types";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import { unobservedSkeletons } from "./frozen-signatures";
import { i6RunnerManifest } from "./i6-runner-manifest";
import { loomCommandsAt } from "./loom-package-root";
import { planOwnership } from "./owner-obligation";
import { NO_TASK_ADVISORIES } from "./task-advisories";
import { UNREAD_RESTORE_SOURCE } from "./restore-source";
import { graphFixture } from "./task-lifecycle";

/** `overrides` replaces input fields, e.g. `testEvidence` for an engine-run graph. */
export function renderI6Brief(task: Task, overrides: Partial<ImplementationBriefInput> = {}): string {
  const template = readFileSync(join(LOOM_PACKAGE_ROOT, IMPLEMENTATION_BRIEF_TEMPLATE), "utf8");
  const rules: ReadonlyMap<RuleDocument, string> = new Map(RULE_DOCUMENTS.map((name) =>
    [name, readFileSync(join(LOOM_PACKAGE_ROOT, "rules", name), "utf8")] as const));
  const verificationManifest = i6RunnerManifest();
  const derivation = deriveTaskImplementationDispatch(task, { verification_manifest: verificationManifest });
  if (derivation.kind !== "dispatch") throw new Error(`expected a dispatch, got ${derivation.kind}`);
  const rendered = renderImplementationBrief({
    template, task, dispatch: derivation.dispatch, verificationManifest,
    planFile: null, spec: { kind: "unavailable", reason: { kind: "no-spec-file" } }, rules, roster: [task],
    ownership: planOwnership(), contracts: [], repositoryRoot: "/repo", restoreSource: UNREAD_RESTORE_SOURCE, commands: loomCommandsAt("/loom"),
    operatorNotes: [], advisories: NO_TASK_ADVISORIES, reopenedFindings: [], frozenSignatures: unobservedSkeletons(graphFixture([task])),
    ...overrides,
  });
  if (!rendered.ok) throw new Error(rendered.error.message);
  return rendered.value.prompt;
}
