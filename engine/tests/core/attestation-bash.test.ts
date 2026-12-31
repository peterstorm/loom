/**
 * An attesting attempt cannot write through Bash either (ADR-0127, loom#323).
 *
 * The edit guard refuses an attesting attempt's Edit and Write (ADR-0085).
 * Its Bash calls are judged by the same write-mode decision, and the paths a
 * command may write, move or delete by the subagent authority guard's own
 * protected-path judgment (`decideProtectedPathWrite`), with the attempt's
 * scope as the protected paths: one classifier, not a second one.
 *
 * - the attesting scope is `attemptScope`, the one definition the Run Scope
 *   capture reads too, so it covers every attempt-baseline artifact;
 * - an empty scope is its own state, and refuses every command but the bare
 *   engine test run and Problem Report, saying why, never a silent allow;
 * - a scope is placed under an absolute project root only, in every spelling;
 * - every command that may write, move, delete or restore a scope file, or a
 *   directory above one, is refused, naming the Task and the file; a refusal
 *   whose rule names no path names none;
 * - reading, comparing and diffing scope files, and the bare engine test run,
 *   pass; a path outside the scope passes: only the attempt's own bytes are held.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  attestedBashRefusal,
  attestedScopeOf,
  placeAttestedScope,
  taskWriteMode,
  type AttestationTask,
  type AttestedBashCommand,
  type AttestedScope,
  type PlacedAttestedScope,
} from "../../src/core/attestation-writes";
import { attemptScope } from "../../src/core/attempt-bytes";
import {
  LEXICAL_FILESYSTEM,
  parseInheritedEnvironment,
  type ProtectedPathContext,
} from "../../src/core/subagent-authority";
import { AUTHORITY_HELPER_OPERATIONS, HARNESS_HOOK_ROUTES } from "../../src/handlers/pre-tool-use/subagent-authority-operations";

const ROOT = "/repo";
const IMPL = "src/ledger.ts";
const TEST = "src/ledger.test.ts";
const EARLIER = "src/journal.ts";

const ATTESTING_TASK: AttestationTask = {
  id: "T7",
  agent: "code-implementer-agent",
  implementation_attestation: true,
  file_list: [IMPL, TEST],
  files_modified: [EARLIER],
  attempt_artifact_baseline: [
    { artifact: IMPL, snapshot: { kind: "sha256", digest: "1".repeat(64) } },
    { artifact: TEST, snapshot: { kind: "sha256", digest: "2".repeat(64) } },
    { artifact: EARLIER, snapshot: { kind: "missing" } },
  ],
};

const context: ProtectedPathContext = {
  cwd: ROOT,
  home: "/home/u",
  helperOperations: AUTHORITY_HELPER_OPERATIONS,
  hookRoutes: HARNESS_HOOK_ROUTES,
  readOnlyScripts: [],
  typedScripts: [],
  cdSearchPath: [],
  environment: parseInheritedEnvironment({}),
  filesystem: LEXICAL_FILESYSTEM,
};

const asWritten = (path: string): readonly string[] => [path];

function placed(scope: AttestedScope): PlacedAttestedScope {
  const result = placeAttestedScope(scope, ROOT, asWritten);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

const SCOPE = placed(attestedScopeOf(ATTESTING_TASK));
const shell = (text: string): AttestedBashCommand => ({ kind: "shell", text });
/** What the shell parses a bare `helper run-tests` or `helper report-problem` as. */
const ENGINE_HELPER: AttestedBashCommand = { kind: "engine-helper" };
const refusal = (command: string): string | null => attestedBashRefusal("T7", shell(command), context, SCOPE);

describe("attestedScopeOf: the paths an attesting attempt holds", () => {
  it("is the attempt's scope: declared files, files earlier attempts modified, every attempt-baseline artifact, each once", () => {
    expect(attestedScopeOf(ATTESTING_TASK)).toEqual({ kind: "held", paths: [IMPL, TEST, EARLIER] });
    expect(attestedScopeOf({ id: "T1", agent: "code-implementer-agent", attempt_artifact_baseline: [{ artifact: "docs/a.md", snapshot: { kind: "missing" } }] }))
      .toEqual({ kind: "held", paths: ["docs/a.md"] });
  });

  it("is empty, as its own state, for a Task that holds no file", () => {
    expect(attestedScopeOf({ id: "T1", agent: "code-implementer-agent", implementation_attestation: true })).toEqual({ kind: "empty" });
  });

  it("covers every attempt-baseline artifact and is exactly attemptScope, so the guard holds every byte the Run Scope judges (architecture-tech-lead-2)", () => {
    const path = fc.constantFrom("src/a.ts", "src/b.ts", "src/c.test.ts", "docs/d.md");
    const snapshot = fc.constantFrom({ kind: "missing" as const }, { kind: "sha256" as const, digest: "f".repeat(64) });
    fc.assert(fc.property(
      fc.array(path), fc.array(path), fc.array(fc.record({ artifact: path, snapshot })),
      (file_list, files_modified, attempt_artifact_baseline) => {
        const task: AttestationTask = { id: "T1", agent: "code-implementer-agent", file_list, files_modified, attempt_artifact_baseline };
        const scope = attestedScopeOf(task);
        const held = scope.kind === "held" ? scope.paths : [];
        expect(held).toEqual(attemptScope(task));
        for (const { artifact } of attempt_artifact_baseline) expect(held).toContain(artifact);
      },
    ));
  });

  it("is what the attesting write mode carries, with the TaskGraph it was read from", () => {
    expect(taskWriteMode({ ok: true, tasks: [ATTESTING_TASK], graphPath: "/repo/.claude/state/g.json" }, "T7"))
      .toEqual({ kind: "attesting", scope: { kind: "held", paths: [IMPL, TEST, EARLIER] }, taskGraphPath: "/repo/.claude/state/g.json" });
  });
});

describe("placeAttestedScope: the scope by absolute path, in every spelling (type-design-analyzer-2)", () => {
  it("places each path under the root, then adds each spelling, each once", () => {
    const spellings = (path: string): readonly string[] => [path, path.replace("/repo", "/mnt/repo"), "relative/ignored"];
    expect(placeAttestedScope({ kind: "held", paths: [IMPL, IMPL] }, ROOT, spellings))
      .toEqual({ ok: true, value: { kind: "held", paths: [`${ROOT}/${IMPL}`, `/mnt/repo/${IMPL}`] } });
  });

  it("keeps an empty scope empty", () => {
    expect(placeAttestedScope({ kind: "empty" }, ROOT, asWritten)).toEqual({ ok: true, value: { kind: "empty" } });
  });

  it("refuses a root that is not absolute: a relative scope protects nothing", () => {
    expect(placeAttestedScope({ kind: "held", paths: [IMPL] }, "repo", asWritten))
      .toEqual({ ok: false, error: "the project root repo is not an absolute path" });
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

  it("names no path when the refusal's rule names none (pr-test-analyzer-2)", () => {
    const message = refusal("claude -p 'restore the ledger'");
    expect(message).toContain("T7 is in attestation mode, and `claude -p 'restore the ledger'` may write, move, delete or restore a file of its scope.");
    expect(message).not.toMatch(/scope \(/);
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
    expect(attestedBashRefusal("T7", ENGINE_HELPER, context, SCOPE)).toBeNull();
    // Recognised only as the recorder's sole bare invocation: the same words judged as shell text are judged as written.
    expect(refusal(run)).not.toBeNull();
  });

  it("refuses every command of an attempt whose scope is empty but a bare engine helper, saying why (silent-failure-hunter-3)", () => {
    const empty = placed({ kind: "empty" });
    for (const command of [`rm ${IMPL}`, `cat ${IMPL}`, "git status"]) {
      const message = attestedBashRefusal("T7", shell(command), context, empty);
      expect(message).toContain("T7 is in attestation mode, but its attempt holds no file");
      expect(message).toContain("Report this to the orchestrator");
    }
    expect(attestedBashRefusal("T7", ENGINE_HELPER, context, empty)).toBeNull();
  });
});
