/**
 * Fakes of the collection probe (ADR-0175) for the suites of its callers:
 * each answers for whatever it is asked and records the question, so a suite
 * can show both what the caller asked and that it asked nothing.
 */
import type { CollectionObservation } from "../../src/core/test-collection";
import { engineRunTestEvidence, POPULATION_ADOPTION } from "../../src/core/test-evidence-authority";
import { newWaveGate } from "../../src/core/wave-gate-model";
import type { ProbeCollection } from "../../src/orchestration/test-collection-probe";
import type { TaskGraph } from "../../src/types";
import { i6RunnerManifest } from "./i6-runner-manifest";
import { value } from "./parse-result";
import { i6PendingTaskFixture, protectedGraphFixture } from "./task-lifecycle";

/** The exact report Vitest 3.2.4 wrote for a file its `include` leaves out, and for a failing `globalSetup`. */
export const VITEST_COLLECTED_NOTHING =
  '<?xml version="1.0" encoding="UTF-8" ?>\n<testsuites name="vitest tests" tests="0" failures="0" errors="0" time="0">\n</testsuites>\n';

type AskedProbe = Readonly<{ probe: ProbeCollection; asked: readonly (readonly string[])[] }>;

function probeAnswering(answer: (files: readonly string[]) => CollectionObservation): AskedProbe {
  const asked: (readonly string[])[] = [];
  return {
    asked,
    probe: async (_root, _collecting, files) => {
      asked.push(files);
      return answer(files);
    },
  };
}

/** A runner that collects every file it is asked about, but `uncollected`. */
export const collectingAllBut = (...uncollected: readonly string[]): AskedProbe =>
  probeAnswering((asked) => ({ kind: "observed", asked, uncollected: asked.filter((file) => uncollected.includes(file)) }));

/** A runner that tells nothing, for `reason`. */
export const collectionUndetermined = (reason: string): AskedProbe =>
  probeAnswering((asked) => ({ kind: "undetermined", asked, uncollected: [], untold: asked, reason }));

/** An executing graph only engine runs prove, its one pending new-tests Task T1 declaring `files` in Wave 1. */
export function engineRunGraph(files: readonly string[], manifest = i6RunnerManifest()): TaskGraph {
  return protectedGraphFixture({
    spec_trace_version: 2, current_phase: "execute", current_wave: 1, phase_artifacts: {}, skipped_phases: [],
    spec_file: null, plan_file: null, executing_tasks: [], wave_gates: { "1": newWaveGate() },
    verification_manifest: manifest,
    test_evidence: value(engineRunTestEvidence(manifest, POPULATION_ADOPTION)),
    tasks: [i6PendingTaskFixture({
      id: "T1", description: "T1", agent: "code-implementer-agent", wave: 1, depends_on: [],
      file_list: [...files], spec_anchors: [], spec_contributions: [], review_status: "pending",
      verification_policy: { regression: { kind: "required" }, new_tests: { kind: "required" } },
    })],
  });
}
