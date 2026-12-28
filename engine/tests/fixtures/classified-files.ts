/** A `TestFileClassification` for a test, made the only way there is: through `classifyTaskFiles`. */
import { declaredAsGone } from "../../src/core/declared-deletions";
import type { NonEmpty } from "../../src/core/orchestration-contract";
import type { TestFileClassification } from "../../src/core/red-then-green-types";
import { classifyTaskFiles, ENGINE_DEFAULT_TEST_FILES, testFileRuleOf, type FrozenTestFiles, type TestFileRule } from "../../src/core/test-file-classification";

/** Which files are tests in a repository that declares nothing. */
export const DEFAULT_TEST_FILE_RULE: TestFileRule = testFileRuleOf(ENGINE_DEFAULT_TEST_FILES);

/** The classification an operator freezes with `suffixes` and no support root. */
export const suffixed = (...suffixes: NonEmpty<string>): FrozenTestFiles => ({ source: "operator-manifest", suffixes });

/** `fileList` classified under `testFiles` (the engine default unless given), with nothing deleted; `created` are the files the Task's baseline records as missing. */
export const classifiedFiles = (
  fileList: readonly string[],
  { created = [], testFiles = ENGINE_DEFAULT_TEST_FILES }: Readonly<{ created?: readonly string[]; testFiles?: FrozenTestFiles }> = {},
): TestFileClassification =>
  classifyTaskFiles(fileList, testFiles, created.map((artifact) => ({ artifact, snapshot: { kind: "missing" as const } })), declaredAsGone({}));
