/**
 * An attesting attempt cannot write through Bash either (ADR-0127, loom#323).
 *
 * The edit guard refuses an attesting attempt's Edit and Write (ADR-0085).
 * Its Bash calls are judged by the same write-mode decision, and the paths a
 * command may write, move or delete by the subagent authority guard's own
 * path judgment (`decideSubagentAuthority`), with the attempt's scope as the
 * protected paths: one classifier, not a second one.
 *
 * - every command that may write, move, delete or restore a scope file, or a
 *   directory above one, is refused, naming the Task and the file;
 * - reading, comparing and diffing scope files, and the bare engine test run,
 *   pass;
 * - a path outside the scope passes: only the attempt's own bytes are held;
 * - an implementing attempt and a caller with no bound attempt are untouched;
 *   an unobservable Task fails closed.
 */

import { describe, expect, it } from "vitest";
import {
  attestedBashRefusal,
  attestedScopeOf,
  taskWriteMode,
  type AttestationTask,
} from "../../src/core/attestation-writes";
import {
  LEXICAL_FILESYSTEM,
  parseInheritedEnvironment,
  type SubagentAuthorityContext,
} from "../../src/core/subagent-authority";
import { AUTHORITY_HELPER_OPERATIONS, HARNESS_HOOK_ROUTES } from "../../src/handlers/pre-tool-use/subagent-authority-operations";

const ROOT = "/repo";
const IMPL = "src/ledger.ts";
const TEST = "src/ledger.test.ts";
const EARLIER = "src/journal.ts";

const ATTESTING_TASK: AttestationTask = {
  id: "T7",
  implementation_attestation: true,
  file_list: [IMPL, TEST],
  files_modified: [EARLIER],
  attempt_artifact_baseline: [
    { artifact: IMPL, snapshot: { kind: "sha256", digest: "1".repeat(64) } },
    { artifact: TEST, snapshot: { kind: "sha256", digest: "2".repeat(64) } },
    { artifact: EARLIER, snapshot: { kind: "missing" } },
  ],
};

const context: SubagentAuthorityContext = {
  cwd: ROOT,
  home: "/home/u",
  runs: { kind: "known", directories: [] },
  protectedDirectories: ["/tmp/claude-subagents"],
  helperOperations: AUTHORITY_HELPER_OPERATIONS,
  hookRoutes: HARNESS_HOOK_ROUTES,
  readOnlyScripts: [],
  cdSearchPath: [],
  environment: parseInheritedEnvironment({}),
  filesystem: LEXICAL_FILESYSTEM,
};

const SCOPE = attestedScopeOf(ATTESTING_TASK).map((path) => `${ROOT}/${path}`);
const refusal = (command: string, isEngineTestRun = false): string | null =>
  attestedBashRefusal("T7", command, context, SCOPE, isEngineTestRun);

describe("attestedScopeOf: the paths an attesting attempt holds", () => {
  it("is the declared files, the files earlier attempts modified, and every attempt-baseline artifact, each once", () => {
    expect(attestedScopeOf(ATTESTING_TASK)).toEqual([IMPL, TEST, EARLIER]);
    expect(attestedScopeOf({ id: "T1", attempt_artifact_baseline: [{ artifact: "docs/a.md", snapshot: { kind: "missing" } }] }))
      .toEqual(["docs/a.md"]);
  });

  it("is what the attesting write mode carries, with the TaskGraph it was read from", () => {
    expect(taskWriteMode({ ok: true, tasks: [ATTESTING_TASK], graphPath: "/repo/.claude/state/g.json" }, "T7"))
      .toEqual({ kind: "attesting", scope: [IMPL, TEST, EARLIER], taskGraphPath: "/repo/.claude/state/g.json" });
  });
});

describe("attestedBashRefusal: the commands that move an attested byte", () => {
  it.each([
    ["deleting a scope file", `rm ${IMPL}`],
    ["moving one away", `mv ${IMPL} /tmp/aside.ts`],
    ["copying over one", `cp /tmp/aside.ts ${IMPL}`],
    ["copying one away, the first step of loom#323", `cp ${IMPL} /tmp/aside.ts`],
    ["restoring one from Git", `git checkout -- ${IMPL}`],
    ["restoring one with git restore", `git restore ${TEST}`],
    ["redirecting into one", `echo x > ${IMPL}`],
    ["appending to one", `printf 'x' >> ${TEST}`],
    ["teeing into one", `echo x | tee ${IMPL}`],
    ["editing one in place", `sed -i 's/a/b/' ${IMPL}`],
    ["truncating one", `truncate -s 0 ${IMPL}`],
    ["touching a file an earlier attempt modified", `touch ${EARLIER}`],
    ["deleting a directory above a scope file", "rm -rf src"],
    ["moving a directory above one", "mv src /tmp/src-aside"],
    ["an absolute path", `rm ${ROOT}/${IMPL}`],
    ["a chain that ends in a run", `rm ${IMPL} && bun /loom/engine/src/cli.ts helper run-tests --files ${TEST}`],
    ["a cd first", `cd src && rm ledger.ts`],
  ])("refuses %s, naming the Task and the file", (_label, command) => {
    const message = refusal(command);
    expect(message).toContain("T7 is in attestation mode");
    expect(message).toContain("No red run is owed");
    // The path the guard judged, as the command spells it: the file, or the directory above it the command reaches.
    expect(message).toMatch(/\((?:\/repo\/)?(?:src|ledger)[^)]*\)/);
  });

  it.each([
    ["reading a scope file", `cat ${IMPL}`],
    ["searching scope files", `grep -n debit ${IMPL} ${TEST}`],
    ["comparing one", `cmp ${IMPL} /tmp/other.ts`],
    ["diffing the scope", "git diff -- src"],
    ["listing it", "ls -la src"],
    ["the status", "git status --short"],
    ["a write outside the scope", "echo notes > /tmp/notes.txt"],
    ["deleting an unrelated file", "rm src/unrelated.ts"],
  ])("admits %s", (_label, command) => {
    expect(refusal(command)).toBeNull();
  });

  it("admits the bare engine test run that names a scope test file", () => {
    const run = `bun /loom/engine/src/cli.ts helper run-tests --files ${TEST}`;
    expect(refusal(run, true)).toBeNull();
    // Recognised only as the recorder's sole bare invocation: the same words judged otherwise are judged as written.
    expect(refusal(run, false)).not.toBeNull();
  });
});
