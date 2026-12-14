/**
 * loom#379, ADR-0152: a Task's Skeleton production files are its non-test
 * files, and a Test Support File is one of them. A fixture another Task
 * compiles against may hold export bindings, so the Skeleton reads the
 * classifier's non-test view, not its implementation files.
 */

import { describe, expect, it } from "vitest";
import { productionFiles, skeletonHolderFiles } from "../../src/core/skeleton/graph-view";
import type { TaskGraph } from "../../src/types";
import { operatorManifest } from "../fixtures/i6-runner-manifest";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";

const MAIN = "svc/src/main/java/a/Brand.java";
const FIXTURE = "svc/src/test/java/a/testfixtures/BrandStates.java";
const TEST = "svc/src/test/java/a/BrandTest.java";
const RESOURCE = "svc/src/test/resources/brand.json";

const holder = taskFixture({
  id: "T1", description: "T1", agent: "code-implementer-agent", wave: 1, depends_on: [],
  file_list: [MAIN, FIXTURE, TEST, RESOURCE], spec_anchors: [], spec_contributions: [], new_tests_required: false,
});

const graphUnder = (document: Readonly<Record<string, unknown>>): TaskGraph =>
  ({ ...graphFixture([holder]), verification_manifest: operatorManifest(document) });

describe("a Task's Skeleton production files under a frozen test support root", () => {
  it("keep the Test Support File beside the implementation files, in file_list order, and drop the test", () => {
    const graph = graphUnder({ schemaVersion: 2, testFileSuffixes: ["Test.java"] });
    expect(productionFiles(graph, holder)).toEqual([MAIN, FIXTURE, RESOURCE]);
    expect(skeletonHolderFiles(graph, holder)).toEqual([MAIN, FIXTURE, RESOURCE]);
  });

  it("are the same files a rootless classification of the same suffixes gives: a root never changes them", () => {
    const rooted = graphUnder({ schemaVersion: 2, testFileSuffixes: ["Test.java"], testSupportRoots: ["svc/src/test/resources"] });
    expect(productionFiles(rooted, holder)).toEqual([MAIN, FIXTURE, RESOURCE]);
  });
});
