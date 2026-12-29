/**
 * shouldBlockDirectEdit — the session id from hook input is PARSED before the
 * roster port is handed one (Fix: raw interpolation bypassed the SessionId
 * brand). An unparseable id fails CLOSED (block): allowing would open direct
 * edits on malformed input.
 *
 * The roster arrives through the injected `ActiveRosterProbe`, so the
 * authorization rule is exercised with plain arrays. Reading the `.active` file
 * is the ADAPTER's job and is tested once, against real files, at the bottom —
 * rather than every authorization case paying for filesystem setup to reach a
 * decision that never touches the filesystem.
 */

import { describe, it, expect, afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";
import fc from "fast-check";
import { execFileSync } from "node:child_process";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { mkdirSync, rmSync, writeFileSync, symlinkSync, mkdtempSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  editPlacement,
  guardedByRoot,
  SESSION_ROSTER,
  shouldBlockDirectEdit as decideDirectEdit,
  UNRESOLVED,
  unresolvedTargets,
  type ActiveRosterEntry,
  type ActiveRosterProbe,
  type ArtifactWriteRequest,
  type AttemptWriteTree,
  type DirectEditCaller,
  type DirectEditPorts,
  type EditSite,
  type EditTargets,
  type OrchestratedRepository,
  type WriteGrantScope,
} from "../../../src/core/block-direct-edits";
import blockDirectEdits, {
  activeRosterProbe,
  artifactWriteRequest,
  canonicalEditTargets,
  canonicalWritePath,
  liveSessionRepository,
  noSessionGraphPointer,
  orchestratedRepositoryOf,
  sessionGraphPointerFile,
  sessionOrchestratedRepository,
  type SessionGraphPointer,
  type SessionGraphPorts,
} from "../../../src/handlers/pre-tool-use/block-direct-edits";
import { SUBAGENT_DIR, pathExistsFailClosed } from "../../../src/config";
import { parseSessionId } from "../../../src/machine/evidence";
import type { ImplementationBinding } from "../../../src/core/implementation-binding";
import { reportingAttempt } from "../../fixtures/problem-report";
import { sessionIdOf } from "../../fixtures/machine-identities";

const orchestrating = () => true;

/** The decision for a harness that names no caller, unless a case states one. */
const shouldBlockDirectEdit = (
  tool: string, session: string, graphExists: () => boolean,
  probe: ActiveRosterProbe = noRoster, ports: Partial<DirectEditPorts> = {},
) => decideDirectEdit(tool, session, graphExists, probe, { caller: SESSION_ROSTER, ...ports });
/** The caller a harness names, holding no binding unless a case gives it one. */
const named = (request: ArtifactWriteRequest, binding: Extract<DirectEditCaller, { kind: "named" }>["binding"] = null): DirectEditCaller =>
  ({ kind: "named", request, binding });
const BOUND: ImplementationBinding = { kind: "bound", authority: reportingAttempt() };

/** chmod 0o000 denies nothing to root; skip the EACCES case there instead of
 *  asserting a permission the OS is not enforcing. */
function readableAsRoot(path: string): boolean {
  try { readFileSync(path); return true; } catch { return false; }
}
const s = `block-direct-${process.pid}-${Date.now()}`;
// A session that never gets an .active file — used by the default-probe test
// so a leftover active-file fixture from earlier cases cannot mask the gate.
const sNoActive = `${s}-no-active`;

/** A roster row, with the brands the port's element type carries. */
const entry = (agentId: string, agentType: string | null = null): ActiveRosterEntry =>
  ({ agentId, agentType } as ActiveRosterEntry);

/** A probe answering with a fixed roster, for every session. */
const roster = (...entries: readonly ActiveRosterEntry[]): ActiveRosterProbe => () => entries;

/** A probe that cannot prove anyone is active. */
const noRoster: ActiveRosterProbe = () => null;

afterAll(() => {
  rmSync(join(SUBAGENT_DIR, `${s}.active`), { force: true });
  rmSync(join(SUBAGENT_DIR, `${sNoActive}.active`), { force: true });
});

describe("shouldBlockDirectEdit — session-id parse boundary", () => {
  it("non-file tools always pass", () => {
    expect(shouldBlockDirectEdit("Bash", s, orchestrating, noRoster).kind).toBe("allow");
  });

  it("no active subagent → block every supported file mutation tool", () => {
    for (const tool of ["Edit", "Write", "MultiEdit", "edit", "write", "multi_edit"]) {
      expect(shouldBlockDirectEdit(tool, s, orchestrating, noRoster).kind, tool).toBe("block");
    }
  });

  it("an EMPTY roster is not an active subagent", () => {
    // A roster that exists but names nobody proves nothing.
    expect(shouldBlockDirectEdit("Edit", s, orchestrating, roster()).kind).toBe("block");
  });

  it("active subagent → allow", () => {
    expect(shouldBlockDirectEdit("Edit", s, orchestrating, roster(entry("code-implementer-agent"))).kind).toBe("allow");
  });

  it("active write-grant agent → allow", () => {
    expect(shouldBlockDirectEdit("Edit", s, orchestrating, roster(entry("pi-grant-abcdef0123456789"))).kind).toBe("allow");
  });

  it("active review agent → block (read-only role)", () => {
    expect(shouldBlockDirectEdit("Edit", s, orchestrating, roster(entry("code-reviewer"))).kind).toBe("block");
  });

  // On Claude Code `agent_id` is an opaque handle, so identity alone can never
  // match IMPL_AGENTS (which holds agent-type NAMES) and every implementation
  // subagent was blocked by the guard meant to let it through. The roster's
  // type column is what answers "may this agent write?".
  describe("authorization by recorded role", () => {
    const decide = (...entries: readonly ActiveRosterEntry[]) =>
      shouldBlockDirectEdit("Edit", s, orchestrating, roster(...entries)).kind;

    it("allows an opaque Claude agent id carrying an implementation role", () => {
      expect(decide(entry("a339f6fd51d78b179", "code-implementer-agent"))).toBe("allow");
    });

    it("allows every implementation role, not just the machine-gated one", () => {
      // Only code-implementer-agent ships a .machine definition, so a
      // binding-based lookup would still strand these.
      for (const role of ["adr-writer-agent", "ts-test-agent", "frontend-agent"]) {
        expect(decide(entry(`opaque${role.length}`, role)), role).toBe("allow");
      }
    });

    it("still blocks an opaque id carrying a read-only role", () => {
      expect(decide(entry("b448e7fe62e89c280", "code-reviewer"))).toBe("block");
    });

    it("blocks an opaque id with no recorded role", () => {
      // Unknown role must not be guessed into authorization.
      expect(decide(entry("c559f80f73f90d391"))).toBe("block");
    });

    it("authorizes on any active entry, not only the first", () => {
      expect(decide(
        entry("d66a091084a01e4a2", "code-reviewer"),
        entry("e77b1a2195b12f5b3", "code-implementer-agent"),
      )).toBe("allow");
    });

    // Pi writes single-column lines (it passes no type) and authorizes via the
    // `pi-grant-` capability prefix. Both must keep working untouched.
    it("keeps Pi write-grant and legacy single-column rosters working", () => {
      expect(decide(entry("pi-grant-abcdef0123456789"))).toBe("allow");
      expect(decide(entry("code-implementer-agent"))).toBe("allow");
    });

    // The write-grant capability is the NAMESPACE, not a suffix shape: the
    // grant record is burned at mint time, so nothing downstream can re-verify
    // a digest, and `parseGrantedAgentId` deliberately admits any binding-safe
    // id inside it. What makes that safe is exclusivity at the other end —
    // `parseReportedAgentId` refuses the namespace for harness-reported ids, so
    // a self-reported id can never reach this roster wearing it. These pin both
    // halves, so a future "tighten the suffix" change cannot quietly stand in
    // for the exclusivity that is actually load-bearing.
    it("admits any binding-SAFE id inside the write-grant namespace", () => {
      for (const id of ["pi-grant-abcdef0123456789", "pi-grant-xyz", "pi-grant-"]) {
        expect(decide(entry(id)), id).toBe("allow");
      }
    });

    it("blocks a near-miss OUTSIDE the namespace, and unsafe ids inside it", () => {
      // Outside the namespace: prefix resemblance is not membership.
      expect(decide(entry("pi-granted-abcdef0123456789"))).toBe("block");
      expect(decide(entry("pi-grant"))).toBe("block");
      // Inside it, but rejected by the binding/path rules parseAgentId applies.
      for (const unsafe of ["pi-grant-a/b", "pi-grant-a b", "pi-grant-..", "pi-grant-a:b"]) {
        expect(decide(entry(unsafe)), unsafe).toBe("block");
      }
    });
  });

  it("a traversal session id fails CLOSED — block, and the roster port is never called", () => {
    for (const evil of ["../../etc", "a/b", "..", "a b", ""]) {
      const probe = vi.fn<ActiveRosterProbe>(() => [entry("code-implementer-agent")]);
      const result = shouldBlockDirectEdit("Write", evil, orchestrating, probe);
      expect(result.kind).toBe("block");
      if (result.kind === "block") expect(result.message).toContain("invalid session id");
      // Even an authorizing roster must not rescue an unparseable id, and the
      // port must never receive one — an adapter may put it in a path.
      expect(probe).not.toHaveBeenCalled();
    }
  });

  it("no task graph → allow regardless of session id", () => {
    expect(shouldBlockDirectEdit("Edit", "../../etc", () => false, noRoster).kind).toBe("allow");
  });

  it("hands the port the BRANDED session id, not the raw string", () => {
    const probe = vi.fn<ActiveRosterProbe>(() => null);
    shouldBlockDirectEdit("Edit", s, orchestrating, probe);
    expect(probe).toHaveBeenCalledWith(parseSessionId(s));
  });

});

// Phase agents (specify, architecture, …) and panel writers must be able to
// write the artifacts their templates promise — but only the CALLING agent's
// role counts, and only inside that role's roots.
describe("shouldBlockDirectEdit — artifact writers (Claude Code caller admission)", () => {
  const PROJECT = "/proj";
  const SPEC = "/proj/.claude/specs/2026-10-02-foo/spec.md";
  const PLAN = "/proj/.claude/plans/2026-10-02-foo.md";
  const CALLER = "a339f6fd51d78b179";

  const decide = (
    entries: readonly ActiveRosterEntry[],
    callerAgentId: string | null,
    targetPath: string | null,
    projectRoot = PROJECT,
  ) => shouldBlockDirectEdit("Write", s, orchestrating, roster(...entries), { caller: named({ callerAgentId, targetPath, projectRoot }) });

  it("phase writer inside its root → allow", () => {
    expect(decide([entry(CALLER, "specify-agent")], CALLER, SPEC).kind).toBe("allow");
    expect(decide([entry(CALLER, "architecture-agent")], CALLER, PLAN).kind).toBe("allow");
    expect(decide([entry(CALLER, "loom:plan-alignment-agent")], CALLER, SPEC).kind).toBe("allow");
  });

  it("phase writer outside its root → block naming the allowed roots", () => {
    const result = decide([entry(CALLER, "specify-agent")], CALLER, "/proj/src/index.ts");
    expect(result.kind).toBe("block");
    if (result.kind === "block") {
      expect(result.message).toContain("specify-agent may write only its artifacts");
      expect(result.message).toContain("/proj/src/index.ts");
      expect(result.message).toContain("/proj/.claude/specs/");
    }
    // Only architecture writes the plan tree.
    expect(decide([entry(CALLER, "specify-agent")], CALLER, PLAN).kind).toBe("block");
    expect(decide([entry(CALLER, "plan-alignment-agent")], CALLER, PLAN).kind).toBe("block");
  });

  it("architecture writes its plan, spec-tree files, and lint rules — and nothing else", () => {
    const architecture = [entry(CALLER, "architecture-agent")];
    expect(decide(architecture, CALLER, PLAN).kind).toBe("allow");
    expect(decide(architecture, CALLER, SPEC).kind).toBe("allow");
    expect(decide(architecture, CALLER, "/proj/.claude/linter/rules/inv-1-pure-core.json").kind).toBe("allow");
    expect(decide(architecture, CALLER, "/proj/.pi/linter/rules/inv-1-pure-core.json").kind).toBe("allow");
    const outside = decide(architecture, CALLER, "/proj/src/index.ts");
    expect(outside.kind).toBe("block");
    if (outside.kind === "block") {
      for (const root of [".claude/plans/", ".claude/specs/", ".claude/linter/rules/", ".pi/linter/rules/"]) {
        expect(outside.message).toContain(`/proj/${root}`);
      }
    }
    // Neighbours of the lint-rule dir stay outside.
    expect(decide(architecture, CALLER, "/proj/.claude/linter/config.json").kind).toBe("block");
    expect(decide(architecture, CALLER, "/proj/.claude/state/active_task_graph.json").kind).toBe("block");
  });

  it("the root itself, a sibling prefix, and `..` escapes are outside", () => {
    const specify = [entry(CALLER, "specify-agent")];
    expect(decide(specify, CALLER, "/proj/.claude/specs").kind).toBe("block");
    expect(decide(specify, CALLER, "/proj/.claude/specs-evil/x.md").kind).toBe("block");
    expect(decide(specify, CALLER, "/proj/.claude/specs/../hooks/x.sh").kind).toBe("block");
    expect(decide(specify, CALLER, "/proj/.claude/specs/a/../../../etc/passwd").kind).toBe("block");
    // A file whose NAME starts with `..` is still inside.
    expect(decide(specify, CALLER, "/proj/.claude/specs/..notes.md").kind).toBe("allow");
  });

  it("non-absolute or unresolvable inputs are never admitted", () => {
    const specify = [entry(CALLER, "specify-agent")];
    expect(decide(specify, CALLER, ".claude/specs/x/spec.md").kind).toBe("block");
    expect(decide(specify, CALLER, null).kind).toBe("block");
    expect(decide(specify, CALLER, "/proj/.claude/specs/x/spec.md", "proj").kind).toBe("block");
  });

  it("main agent (null caller) is blocked even while a phase agent is active", () => {
    const result = decide([entry(CALLER, "specify-agent")], null, SPEC);
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain("Direct edits not allowed");
  });

  it("a caller id that is not on the roster is blocked", () => {
    expect(decide([entry(CALLER, "specify-agent")], "f00000000000000000", SPEC).kind).toBe("block");
  });

  it("a caller with no recorded role is blocked", () => {
    expect(decide([entry(CALLER)], CALLER, SPEC).kind).toBe("block");
  });

  it("read-only roles are blocked inside the roots, even beside an active phase writer", () => {
    for (const role of ["code-reviewer", "arch-judge-agent", "review-verifier-agent", "decompose-agent"]) {
      const result = decide([entry("writer0000000000", "specify-agent"), entry(CALLER, role)], CALLER, SPEC);
      expect(result.kind, role).toBe("block");
      if (result.kind === "block") expect(result.message, role).toContain("Direct edits not allowed");
    }
  });

  it("panel writer inside specs → allow; inside plans → block", () => {
    for (const role of ["arch-interviewer-agent", "arch-designer-agent"]) {
      expect(decide([entry(CALLER, role)], CALLER, "/proj/.claude/specs/x/panel-runs/run.y/interview.md").kind, role).toBe("allow");
      expect(decide([entry(CALLER, role)], CALLER, PLAN).kind, role).toBe("block");
    }
  });

  it("lends no running implementation Agent's authority to the main agent, a reviewer or an unknown caller", () => {
    const running = entry("implementer00000", "code-implementer-agent");
    for (const [callerAgentId, entries] of [
      [null, [running]],
      [CALLER, [running, entry(CALLER, "code-reviewer")]],
      [CALLER, [running, entry(CALLER)]],
      ["f00000000000000000", [running]],
    ] as const) {
      const result = shouldBlockDirectEdit("Write", s, orchestrating, roster(...entries), {
        caller: named({ callerAgentId, targetPath: "/proj/src/x.ts", projectRoot: PROJECT }),
      });
      expect(result, String(callerAgentId)).toMatchObject({ kind: "block", message: expect.stringContaining("Direct edits not allowed") });
    }
  });

  it("keeps a phase writer to its own roots while an implementation Agent runs", () => {
    const entries = [entry("implementer00000", "code-implementer-agent"), entry(CALLER, "specify-agent")];
    expect(decide(entries, CALLER, SPEC).kind).toBe("allow");
    expect(decide(entries, CALLER, "/proj/src/x.ts")).toMatchObject({ kind: "block", message: expect.stringContaining("specify-agent may write only its artifacts") });
  });

  it("refuses an implementation caller that carries no binding", () => {
    expect(decide([entry(CALLER, "code-implementer-agent")], CALLER, "/proj/src/x.ts").kind).toBe("block");
  });

  it("judges an implementation role named without its suffix by its binding too, as the shell that bound it does", () => {
    const aliased = (binding: ImplementationBinding) => shouldBlockDirectEdit("Write", s, orchestrating, roster(entry(CALLER, "code-implementer")), {
      caller: named({ callerAgentId: CALLER, targetPath: "/proj/src/x.ts", projectRoot: PROJECT }, binding),
    });
    expect(aliased(BOUND).kind).toBe("allow");
    expect(aliased({ kind: "pending", reason: "not yet" })).toMatchObject({ kind: "block", message: expect.stringContaining("retriable") });
  });

  it("still names the caller when the project root cannot be resolved, and admits no artifact write then", () => {
    const unrooted = (callerAgentId: string | null, row: ActiveRosterEntry, binding: ImplementationBinding | null = null) => shouldBlockDirectEdit(
      "Write", s, orchestrating, roster(row), { caller: named({ callerAgentId, targetPath: SPEC, projectRoot: null }, binding) },
    );
    expect(unrooted(null, entry("implementer00000", "code-implementer-agent")).kind).toBe("block");
    expect(unrooted(CALLER, entry(CALLER, "specify-agent"))).toMatchObject({ kind: "block", message: expect.stringContaining("cannot resolve the project root") });
    expect(unrooted(CALLER, entry(CALLER, "code-reviewer"))).toMatchObject({ kind: "block", message: expect.stringContaining("Direct edits not allowed") });
    // An implementation Agent's authority is its attempt, which no project root bounds.
    expect(unrooted(CALLER, entry(CALLER, "code-implementer-agent"), BOUND).kind).toBe("allow");
  });

  it("leaves the no-task-graph pass alone", () => {
    expect(shouldBlockDirectEdit("Write", s, () => false, noRoster, { caller: named({ callerAgentId: null, targetPath: null, projectRoot: PROJECT }) }).kind).toBe("allow");
  });
});

describe("artifactWriteRequest — the handler's canonicalization shell", () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
  const project = () => {
    const d = canonicalTempDir("loom-artifact-write-");
    dirs.push(d);
    mkdirSync(join(d, ".claude", "specs", "foo"), { recursive: true });
    return d;
  };
  const input = (over: Record<string, unknown>) => ({
    tool_name: "Write", tool_input: {}, session_id: s, ...over,
  }) as Parameters<typeof artifactWriteRequest>[0];
  /** The request of a call made in the project `d`, whose graph armed the guard. */
  const requestIn = (d: ReturnType<typeof project>, over: Record<string, unknown>) =>
    artifactWriteRequest(input({ cwd: d, ...over }), { kind: "root", root: d });

  it("resolves a relative file_path against cwd and canonicalizes not-yet-existing files", () => {
    const d = project();
    const request = requestIn(d, { agent_id: "a1", tool_input: { file_path: ".claude/specs/foo/new/spec.md" } });
    expect(request).toEqual({ callerAgentId: "a1", targetPath: join(d, ".claude/specs/foo/new/spec.md"), projectRoot: d });
  });

  it("main-agent calls carry a null caller; non-file tools a null target", () => {
    const d = project();
    expect(requestIn(d, { tool_input: { file_path: "x.md" } }).callerAgentId).toBeNull();
    expect(requestIn(d, { tool_name: "Bash", tool_input: { command: "ls" } }).targetPath).toBeNull();
  });

  it("a symlinked dir inside the specs root resolves to where it really points — and is blocked", () => {
    const d = project();
    const outside = join(d, "src");
    mkdirSync(outside);
    symlinkSync(outside, join(d, ".claude", "specs", "foo", "escape"));
    const request = requestIn(d, { agent_id: "a1", tool_input: { file_path: join(d, ".claude/specs/foo/escape/evil.ts") } });
    expect(request.targetPath).toBe(join(outside, "evil.ts"));
    const result = shouldBlockDirectEdit("Write", s, orchestrating, roster(entry("a1", "specify-agent")), { caller: named(request) });
    expect(result.kind).toBe("block");
    // The honest path through the same project is admitted.
    const honest = requestIn(d, { agent_id: "a1", tool_input: { file_path: join(d, ".claude/specs/foo/spec.md") } });
    expect(shouldBlockDirectEdit("Write", s, orchestrating, roster(entry("a1", "specify-agent")), { caller: named(honest) }).kind).toBe("allow");
  });

  it("a dangling symlink target is unresolvable (a write would follow it out)", () => {
    const d = project();
    const link = join(d, ".claude", "specs", "foo", "dangling.md");
    symlinkSync(join(d, "nowhere", "x.md"), link);
    expect(canonicalWritePath(link)).toBeNull();
    expect(requestIn(d, { agent_id: "a1", tool_input: { file_path: link } }).targetPath).toBeNull();
  });

  it("a MultiEdit from a writer carries its file_path and agent_id into an admitted request", () => {
    const d = project();
    const request = requestIn(d, { agent_id: "a1", tool_name: "MultiEdit", tool_input: { file_path: ".claude/specs/foo/spec.md", edits: [] } });
    expect(request).toEqual({ callerAgentId: "a1", targetPath: join(d, ".claude/specs/foo/spec.md"), projectRoot: d });
    expect(shouldBlockDirectEdit("MultiEdit", s, orchestrating, roster(entry("a1", "specify-agent")), { caller: named(request) }).kind).toBe("allow");
  });

  it.each([
    ["an unknown project leaves the request without a root AND announces why on stderr", { kind: "unknown", reason: "Git answered nothing" },
      "block-direct-edits: Git answered nothing — no artifact-writer admission for this call\n"],
    ["no graph leaves the request without a root, and says nothing", { kind: "none" }, ""],
  ] as const)("%s", (_name, armed, announced) => {
    const d = project();
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      expect(artifactWriteRequest(input({ cwd: d, agent_id: "a1", tool_input: { file_path: "x.md" } }), armed))
        .toEqual({ callerAgentId: "a1", targetPath: join(d, "x.md"), projectRoot: null });
    } finally {
      stderr.mockRestore();
    }
    expect(written.join("")).toBe(announced);
  });

  it("a file named through a symlinked project dir lies under the project's real root", () => {
    const d = project();
    const alias = join(d, "..", `${d.split("/").pop()}-alias`);
    symlinkSync(d, alias);
    dirs.push(alias);
    const request = requestIn(d, { cwd: alias, agent_id: "a1", tool_input: { file_path: ".claude/specs/foo/spec.md" } });
    expect(request).toMatchObject({ projectRoot: d, targetPath: join(d, ".claude/specs/foo/spec.md") });
  });
});

describe("activeRosterProbe — the adapter that reads the .active file", () => {
  const write = (contents: string) => {
    mkdirSync(SUBAGENT_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(join(SUBAGENT_DIR, `${s}.active`), contents);
  };
  const read = () => activeRosterProbe(sessionIdOf(s));

  it("answers null when no flag file exists", () => {
    rmSync(join(SUBAGENT_DIR, `${s}.active`), { force: true });
    expect(read()).toBeNull();
  });

  it("answers null for an EMPTY flag file — a zero-byte roster proves nothing", () => {
    write("");
    expect(read()).toBeNull();
  });

  it("reads a two-column roster into id/type pairs", () => {
    write("a339f6fd51d78b179\tcode-implementer-agent\n");
    expect(read()).toEqual([{ agentId: "a339f6fd51d78b179", agentType: "code-implementer-agent" }]);
  });

  it("reads a legacy single-column roster with a null type", () => {
    write("code-implementer-agent\n");
    expect(read()).toEqual([{ agentId: "code-implementer-agent", agentType: null }]);
  });

  it("feeds the gate end-to-end: a real roster file authorizes a real edit", () => {
    // The wiring proof the array-fixture cases above deliberately do not carry.
    write("a339f6fd51d78b179\tcode-implementer-agent\n");
    expect(shouldBlockDirectEdit("Edit", s, orchestrating, activeRosterProbe).kind).toBe("allow");

    write("b448e7fe62e89c280\tcode-reviewer\n");
    expect(shouldBlockDirectEdit("Edit", s, orchestrating, activeRosterProbe).kind).toBe("block");
  });
});

describe("block-direct-edits handler — malformed stdin fails CLOSED (round-11)", () => {
  it("non-JSON stdin → block, never a rethrow or a silent allow", async () => {
    // A parse crash exits 1 which is NON-blocking for PreToolUse — it would
    // wave the edit past the direct-edit guard. Fail CLOSED instead.
    const result = await blockDirectEdits("{not json", []);
    expect(result.kind).toBe("block");
    if (result.kind === "block") {
      expect(result.message).toContain("malformed hook input");
    }
  });

  it("JSON that is not a hook payload (null, wrong shape) → block, never a crash", async () => {
    for (const stdin of ["null", "42", "[]", '{"tool_name":"Edit"}', '{"tool_input":{}}']) {
      const result = await blockDirectEdits(stdin, []);
      expect(result.kind, stdin).toBe("block");
      if (result.kind === "block") expect(result.message, stdin).toContain("malformed hook input");
    }
  });
});

describe("pathExistsFailClosed — fail-closed existence probe (round-40 C1/C2)", () => {
  const absent = join(tmpdir(), `loom-absent-${process.pid}-${Date.now()}`);

  it("ENOENT is the only absent answer", () => {
    expect(pathExistsFailClosed(absent)).toBe(false);
  });

  it("an existing path is present", () => {
    expect(pathExistsFailClosed(process.cwd())).toBe(true);
  });

  it("a non-ENOENT access error (ELOOP symlink loop) assumes present — fail closed", () => {
    const dir = mkdtempSync(join(tmpdir(), "loom-failclosed-"));
    try {
      const loop = join(dir, "loop");
      symlinkSync(loop, loop); // self-referencing symlink → ELOOP on access
      expect(pathExistsFailClosed(loop)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("shouldBlockDirectEdit — the arming port is required (lazy-arming doctrine)", () => {
  it("the probe decides: a proven-absent graph allows, a proven-present graph blocks", () => {
    // The probe-to-decision mapping the lazy-arming doctrine pins: the SAME
    // session must ALLOW when the injected probe proves no task graph and
    // BLOCK when it proves one — the arming decision is the probe's, made at
    // call time, never the module's (the old round-40 concern — fail-closed
    // arming — now lives in the probe itself, `pathExistsFailClosed`).
    expect(shouldBlockDirectEdit("Edit", sNoActive, () => false).kind).toBe("allow");
    expect(shouldBlockDirectEdit("Edit", sNoActive, () => true).kind).toBe("block");
    // Type-level pins, typed and never executed: no default stands in for the
    // arming decision, nor for whose authority the write is judged by.
    // @ts-expect-error the task-graph port is required — no frozen default stands in
    const unarmed: Parameters<typeof decideDirectEdit> = ["Edit", sNoActive];
    // @ts-expect-error the caller is required — leaving it out must not mean the roster decides
    const uncalled: DirectEditPorts = {};
    void [unarmed, uncalled];
  });
});

describe("activeRosterProbe — the adapter's catch branch (round-41 A2)", () => {
  /**
   * The probe's own comment promises the failure is ANNOUNCED rather than
   * swallowed: "silence here would make a permissions or race problem
   * indistinguishable from 'no subagent active'". The ELOOP case for the
   * sibling `pathExistsFailClosed` was pinned; this branch was not, so the
   * promise rested on reading the code.
   *
   * Reached through a REAL failure — a roster file that exists and is
   * non-empty but cannot be read — rather than by stubbing `readActiveAgentRoles`,
   * so the test proves the adapter converts what the filesystem actually throws.
   */
  const dirs: string[] = [];
  const originalSubagentDir = process.env.LOOM_SUBAGENT_DIR;

  afterAll(() => {
    if (originalSubagentDir === undefined) delete process.env.LOOM_SUBAGENT_DIR;
    else process.env.LOOM_SUBAGENT_DIR = originalSubagentDir;
    for (const dir of dirs) {
      try { chmodSync(dir, 0o700); } catch { /* best effort before removal */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * The shared ELOOP fixture: both announcement cases below prove the SAME
   * probe through the SAME failure (a self-referencing symlink roster), so the
   * setup lives once here and each test keeps only the assertion that makes it
   * distinct.
   */
  const eloopAnnouncement = (): { result: ReturnType<typeof activeRosterProbe>; written: string[] } => {
    const dir = mkdtempSync(join(tmpdir(), "loom-roster-eloop-"));
    dirs.push(dir);
    process.env.LOOM_SUBAGENT_DIR = dir;
    const session = sessionIdOf(`roster-eloop-${process.pid}`);
    const active = join(dir, `${session}.active`);
    symlinkSync(active, active);

    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      return { result: activeRosterProbe(session), written };
    } finally {
      stderr.mockRestore();
    }
  };

  it("an ELOOP roster returns null AND announces the cause on stderr", () => {
    const { result, written } = eloopAnnouncement();
    expect(result).toBeNull();
    expect(written.join("")).toContain("block-direct-edits: cannot check");
    expect(written.join("")).toContain("ELOOP");
  });

  it("an unreadable roster file returns null AND announces the cause on stderr", () => {
    const dir = mkdtempSync(join(tmpdir(), "loom-roster-eacces-"));
    dirs.push(dir);
    process.env.LOOM_SUBAGENT_DIR = dir;
    const session = sessionIdOf(`roster-eacces-${process.pid}`);
    const active = join(dir, `${session}.active`);
    writeFileSync(active, "agent-1\tcode-reviewer\n");
    chmodSync(active, 0o000);
    if (readableAsRoot(active)) return; // running as root: the mode is not enforced

    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      expect(activeRosterProbe(session)).toBeNull();
    } finally {
      stderr.mockRestore();
    }
    expect(written.join("")).toContain("block-direct-edits: cannot check");
    expect(written.join("")).toContain("falling through to block");
  });

  it("the announcement names the ELOOP cause family", () => {
    // Same probe, same failure as the case above — this test keeps only its
    // distinguishing assertion: the cause WORD must be ELOOP (or the label a
    // Node upgrade substitutes for it), which pinning the exact current
    // message alone would not survive.
    const { result, written } = eloopAnnouncement();
    expect(result).toBeNull();
    expect(written.join("")).toMatch(/ELOOP|symbolic link/i);
  });

  it("null from the probe makes the gate fail CLOSED", () => {
    const session = sessionIdOf(`roster-null-${process.pid}`);
    expect(shouldBlockDirectEdit("Edit", session, orchestrating, () => null).kind).toBe("block");
  });

  it("an absent roster file answers null without entering the catch (no diagnostic)", () => {
    const dir = mkdtempSync(join(tmpdir(), "loom-roster-absent-"));
    dirs.push(dir);
    process.env.LOOM_SUBAGENT_DIR = dir;
    const session = sessionIdOf(`roster-absent-${process.pid}`);

    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      expect(activeRosterProbe(session)).toBeNull();
    } finally {
      stderr.mockRestore();
    }
    expect(written.join("")).toBe("");
  });
});

describe("shouldBlockDirectEdit — panel-artifact admission (grammar-constrained-decoding seam gap)", () => {
  /**
   * The panel templates promise write capability the guard once did not admit:
   * the interviewer writes the run's interview digest and the designer writes
   * one candidate per lens under the run's panel-runs dir ("a spawn with no
   * scoped Pi write grant fails confusingly at its first edit"). On Claude Code
   * that capability is the ONE caller-identity admission (`ArtifactWriteRequest`
   * + `artifactWriteRoots`): the CALLING panel writer may write under the spec
   * tree, and nothing else on the roster lends it that capability.
   */
  const PROJECT = "/proj";
  const INTERVIEWER = "a339f6fd51d78b179";
  const JUDGE = "b448e7fe62e89c280";
  const request = (callerAgentId: string | null, targetPath: string | null) =>
    ({ callerAgentId, targetPath, projectRoot: PROJECT });
  const panel = roster(entry(JUDGE, "arch-judge-agent"), entry(INTERVIEWER, "arch-interviewer-agent"));
  const decide = (callerAgentId: string | null, targetPath: string | null) =>
    shouldBlockDirectEdit("Write", s, orchestrating, panel, { caller: named(request(callerAgentId, targetPath)) }).kind;

  it("allows each panel writer role on its run's panel-runs artifact path", () => {
    expect(decide(INTERVIEWER, "/proj/.claude/specs/2026-09-16-grammar-constrained-decoding/panel-runs/run-1/interview.md")).toBe("allow");
    const designer = roster(entry("opaque-designer", "arch-designer-agent"));
    expect(shouldBlockDirectEdit("Write", s, orchestrating, designer, { caller: named(request("opaque-designer", "/proj/.claude/specs/slug/panel-runs/run-1/candidates/candidate-lens.md")) }).kind).toBe("allow");
  });

  it("finds the caller's entry anywhere on the roster, not only the first", () => {
    // The judge is listed first; the interviewer caller is still recognised.
    expect(decide(INTERVIEWER, "/proj/.claude/specs/slug/panel-runs/run-1/interview.md")).toBe("allow");
  });

  it("blocks a panel writer targeting outside the spec tree, including a normalizing `..` escape", () => {
    for (const evil of [
      "/proj/.claude/plans/plan.md",
      "/proj/engine/src/core/x.ts",
      "/outside.md",
      "/proj/.claude/specs/../state/active_task_graph.json",
    ]) {
      expect(decide(INTERVIEWER, evil), evil).toBe("block");
    }
  });

  it("blocks a panel writer with NO provable target — fail closed", () => {
    expect(decide(INTERVIEWER, null)).toBe("block");
  });

  it("blocks the judge on an in-scope target even beside an active panel writer — read-only role", () => {
    expect(decide(JUDGE, "/proj/.claude/specs/slug/panel-runs/run-1/candidates/candidate-lens.md")).toBe("block");
  });

  it("blocks the main agent (no caller) while a panel writer is active — the writer's role is not lent out", () => {
    expect(decide(null, "/proj/.claude/specs/slug/panel-runs/run-1/interview.md")).toBe("block");
  });

  it("admits by the roster only when the harness names no caller", () => {
    const impl = roster(entry("code-implementer-agent"));
    expect(shouldBlockDirectEdit("Edit", s, orchestrating, impl).kind).toBe("allow");
    expect(shouldBlockDirectEdit("Edit", s, orchestrating, impl, { caller: named(request(null, "/etc/passwd")) }).kind).toBe("block");
  });

  it("both admissions share ONE roster probe", () => {
    const probe = vi.fn<ActiveRosterProbe>(() => [entry(INTERVIEWER, "arch-interviewer-agent")]);
    shouldBlockDirectEdit("Write", s, orchestrating, probe, { caller: named(request(INTERVIEWER, "/proj/.claude/specs/slug/panel-runs/run-1/interview.md")) });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("a traversal session id still fails CLOSED before the artifact admission", () => {
    const probe = vi.fn<ActiveRosterProbe>(() => [entry(INTERVIEWER, "arch-interviewer-agent")]);
    const result = shouldBlockDirectEdit("Write", "../../etc", orchestrating, probe, { caller: named(request(INTERVIEWER, "/proj/.claude/specs/x.md")) });
    expect(result.kind).toBe("block");
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("block-direct-edits handler — artifact-writer admission (end-to-end wiring)", () => {
  /**
   * The wiring proof the array-fixture cases above deliberately do not carry:
   * the handler reads the real roster, canonicalizes the raw file_path against
   * the hook's cwd and project dir, and hands core the CALLER's identity — so a
   * real .claude/specs target admits the calling panel writer, while an
   * in-repository target outside its roots and a main-agent call stay blocked.
   * The guard is armed HERE, not by the checkout: `LOOM_STATE_PATH` is
   * re-pointed at a per-suite State File in the project's canonical
   * `.claude/state/` layout (the lazy resolver the handler probes reads it at
   * decision time, and the orchestrated repository is derived from it), so the
   * assertions hold on a fresh CI checkout exactly as they do in a checkout
   * hosting a live orchestration run — a test that silently depended on the
   * developer's state file passed locally and allowed every edit on CI.
   */
  const originalStatePath = process.env.LOOM_STATE_PATH;
  const originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
  const project = canonicalTempDir("loom-handler-artifact-");
  const statePath = join(project, ".claude", "state", "active_task_graph.json");
  const CALLER = "a339f6fd51d78b179";

  beforeEach(() => {
    mkdirSync(join(project, ".claude", "state"), { recursive: true });
    writeFileSync(statePath, "{}");
    process.env.LOOM_STATE_PATH = statePath;
    process.env.CLAUDE_PROJECT_DIR = project;
    mkdirSync(SUBAGENT_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(join(SUBAGENT_DIR, `${s}.active`), `${CALLER}\tarch-interviewer-agent\n`);
  });

  afterEach(() => {
    if (originalStatePath === undefined) delete process.env.LOOM_STATE_PATH;
    else process.env.LOOM_STATE_PATH = originalStatePath;
    if (originalProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    rmSync(statePath, { force: true });
  });

  afterAll(() => {
    rmSync(project, { recursive: true, force: true });
  });

  const run = (over: Record<string, unknown>) => blockDirectEdits(JSON.stringify({
    tool_name: "Write",
    session_id: s,
    cwd: project,
    ...over,
  }), []);

  it("a real .claude/specs target admits the calling panel writer", async () => {
    const target = join(project, ".claude", "specs", "panel-runs", `run-${process.pid}`, "interview.md");
    expect((await run({ agent_id: CALLER, tool_input: { file_path: target } })).kind).toBe("allow");
  });

  it("an in-repository target outside its roots stays blocked for the panel writer", async () => {
    const result = await run({ agent_id: CALLER, tool_input: { file_path: join(project, "src", "index.ts") } });
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain("arch-interviewer-agent may write only its artifacts");
  });

  it("a target outside the orchestrated repository is not the guard's concern, even for the panel writer", async () => {
    const outside = canonicalTempDir("loom-handler-outside-");
    try {
      expect((await run({ agent_id: CALLER, tool_input: { file_path: join(outside, "notes.md") } })).kind).toBe("allow");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("the main agent (no agent_id) stays blocked on the same in-scope target", async () => {
    const target = join(project, ".claude", "specs", "panel-runs", `run-${process.pid}`, "interview.md");
    const result = await run({ tool_input: { file_path: target } });
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain("BLOCKED: Direct edits not allowed");
  });
});

// ─── Guard scope: the orchestrated repository and Loom's protected dirs ─────

/** A protected Loom directory far from every repository root the cases use. */
const PROTECTED = "/loom-protected";
const resolvedRepository = (...roots: readonly [string, ...string[]]): OrchestratedRepository =>
  ({ kind: "resolved", roots, protectedRoots: [PROTECTED] });
const resolvedTargets = (...paths: readonly [string, ...string[]]): EditTargets => ({ kind: "resolved", paths });

describe("guardedByRoot / editPlacement — the pure placement rule", () => {
  it.each([
    ["/repo", "/repo", true, "the root itself"],
    ["/repo", "/repo/src/x.ts", true, "a file below the root"],
    ["/repo", "/repo/.claude/worktrees/agent-1/x.ts", true, "a nested worktree directory stays inside"],
    ["/repo", "/repo/..notes.md", true, "a name starting with `..` is inside"],
    ["/repo", "/repo-foo/x.ts", false, "a sibling sharing the prefix is outside"],
    ["/repo", "/repo2", false, "a sibling sharing the prefix (no separator) is outside"],
    ["/repo", "/other/x.ts", false, "an unrelated tree is outside"],
    ["/repo", "/", false, "an ancestor is outside"],
    ["/repo", "/repo/../other/x.ts", false, "a `..` escape is judged after normalisation"],
    ["/repo", "repo/x.ts", true, "a relative target cannot be placed — fails closed"],
    ["repo", "/elsewhere/x.ts", true, "a relative root cannot be placed — fails closed"],
  ])("guardedByRoot(%s, %s) = %s — %s", (root, target, guarded) => {
    expect(guardedByRoot(root, target)).toBe(guarded);
  });

  it("anything unresolved places the call inside", () => {
    expect(editPlacement(UNRESOLVED, resolvedTargets("/elsewhere/x.ts")).kind).toBe("inside");
    expect(editPlacement(resolvedRepository("/repo"), unresolvedTargets("unreadable")).kind).toBe("inside");
    expect(editPlacement(UNRESOLVED, unresolvedTargets("unreadable")).kind).toBe("inside");
  });

  it("one guarded target places the whole call inside; every root counts", () => {
    expect(editPlacement(resolvedRepository("/repo"), resolvedTargets("/tmp/a", "/repo/b")).kind).toBe("inside");
    expect(editPlacement(resolvedRepository("/repo", "/second"), resolvedTargets("/second/x")).kind).toBe("inside");
    expect(editPlacement(resolvedRepository("/repo", "/second"), resolvedTargets("/tmp/a", "/repo-x/b")).kind).toBe("outside");
  });

  const segment = fc.stringMatching(/^[A-Za-z0-9_-]{1,8}$/);
  const absoluteDir = fc.array(segment, { minLength: 1, maxLength: 4 }).map((parts) => `/${parts.join("/")}`);

  it("property: a path below the root (or the root itself) is always inside", () => {
    fc.assert(fc.property(absoluteDir, fc.array(segment, { maxLength: 4 }), (root, below) => {
      const target = below.length === 0 ? root : `${root}/${below.join("/")}`;
      expect(editPlacement(resolvedRepository(root), resolvedTargets(target)).kind).toBe("inside");
    }));
  });

  it("property: a sibling sharing the root as a string prefix is always outside (segment boundary)", () => {
    fc.assert(fc.property(absoluteDir, segment, fc.array(segment, { maxLength: 3 }), (root, suffix, below) => {
      const sibling = [`${root}${suffix}`, ...below].join("/");
      expect(editPlacement(resolvedRepository(root), resolvedTargets(sibling)).kind).toBe("outside");
    }));
  });

  it("property: adding a target never moves a call from inside to outside", () => {
    fc.assert(fc.property(absoluteDir, absoluteDir, absoluteDir, (root, first, second) => {
      const one = editPlacement(resolvedRepository(root), resolvedTargets(first));
      const both = editPlacement(resolvedRepository(root), resolvedTargets(first, second));
      if (one.kind === "inside") expect(both.kind).toBe("inside");
    }));
  });
});

describe("shouldBlockDirectEdit — placement gates every admission", () => {
  const inside = (): EditSite => ({ repository: resolvedRepository("/repo"), targets: resolvedTargets("/repo/src/x.ts") });
  const outside = (): EditSite => ({ repository: resolvedRepository("/repo"), targets: resolvedTargets("/scratch/x.ts") });

  it("the main agent may write outside the orchestrated repository; inside it stays blocked", () => {
    expect(shouldBlockDirectEdit("Edit", sNoActive, orchestrating, noRoster, { locateEdit: outside }).kind).toBe("allow");
    const blocked = shouldBlockDirectEdit("Edit", sNoActive, orchestrating, noRoster, { locateEdit: inside });
    expect(blocked.kind).toBe("block");
    if (blocked.kind === "block") expect(blocked.message).toContain("Direct edits not allowed");
  });

  it("an omitted placement judges the write inside", () => {
    expect(shouldBlockDirectEdit("Edit", sNoActive, orchestrating, noRoster).kind).toBe("block");
  });

  it("placement is never consulted when disarmed, for a non-file tool, or on an invalid session id", () => {
    const probe = vi.fn(outside);
    expect(shouldBlockDirectEdit("Edit", sNoActive, () => false, noRoster, { locateEdit: probe }).kind).toBe("allow");
    expect(shouldBlockDirectEdit("Bash", sNoActive, orchestrating, noRoster, { locateEdit: probe }).kind).toBe("allow");
    expect(shouldBlockDirectEdit("Edit", "../../etc", orchestrating, noRoster, { locateEdit: probe }).kind).toBe("block");
    expect(probe).not.toHaveBeenCalled();
  });

  it("inside the repository every admission is unchanged", () => {
    const request = { callerAgentId: "a1", targetPath: "/proj/src/x.ts", projectRoot: "/proj" };
    const writer = shouldBlockDirectEdit("Write", sNoActive, orchestrating, roster(entry("a1", "specify-agent")), { caller: named(request), locateEdit: inside });
    expect(writer.kind).toBe("block");
    if (writer.kind === "block") expect(writer.message).toContain("specify-agent may write only its artifacts");
    expect(shouldBlockDirectEdit("Edit", sNoActive, orchestrating, roster(entry("code-implementer-agent")), { locateEdit: inside }).kind).toBe("allow");
  });
});

describe("protected Loom directories stay guarded wherever they lie (code-reviewer-1)", () => {
  // Default layout: the subagent dir and the machine-definitions dir both sit
  // OUTSIDE the orchestrated repository, and only Bash is covered by
  // guard-state-file — so placement alone must keep them guarded.
  const subagents = "/tmp/claude-subagents";
  const machines = "/opt/loom/machines";
  const repository: OrchestratedRepository = { kind: "resolved", roots: ["/repo"], protectedRoots: [subagents, machines] };
  const protectedTargets = [
    [`${subagents}/${sNoActive}.evidence.jsonl`, "the evidence ledger"],
    [`${subagents}/${sNoActive}.active`, "the active roster"],
    [`${subagents}/${sNoActive}.task_graph`, "the TaskGraph pointer"],
    [`${machines}/code-implementer-agent.json`, "a machine definition"],
  ] as const;
  const parentWrite = (target: string) => shouldBlockDirectEdit(
    "Write", sNoActive, orchestrating, noRoster, { locateEdit: () => ({ repository, targets: resolvedTargets(target) }) },
  );

  it.each(protectedTargets)("%s (%s) is placed inside and blocked for the parent", (target) => {
    expect(editPlacement(repository, resolvedTargets(target)).kind).toBe("inside");
    const result = parentWrite(target);
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain("Direct edits not allowed");
  });

  it("one protected target guards a batch that is otherwise outside", () => {
    expect(editPlacement(repository, resolvedTargets("/scratch/a.md", `${machines}/x.json`)).kind).toBe("inside");
  });

  it("a scratch path outside both the repository and every protected directory is still allowed", () => {
    expect(editPlacement(repository, resolvedTargets("/scratch/notes.md")).kind).toBe("outside");
    expect(parentWrite("/scratch/notes.md").kind).toBe("allow");
    // Segment boundary: a sibling sharing a protected root's prefix is outside.
    expect(parentWrite(`${subagents}-other/notes.md`).kind).toBe("allow");
  });

  const segment = fc.stringMatching(/^[A-Za-z0-9_-]{1,8}$/);
  const absoluteDir = fc.array(segment, { minLength: 1, maxLength: 4 }).map((parts) => `/${parts.join("/")}`);

  it("property: a path at or below any protected root is inside, whatever the repository roots", () => {
    fc.assert(fc.property(absoluteDir, absoluteDir, fc.array(segment, { maxLength: 4 }), (repoRoot, protectedRoot, below) => {
      const target = below.length === 0 ? protectedRoot : `${protectedRoot}/${below.join("/")}`;
      const placed = editPlacement({ kind: "resolved", roots: [repoRoot], protectedRoots: [protectedRoot] }, resolvedTargets(target));
      expect(placed.kind).toBe("inside");
    }));
  });
});

describe("shouldBlockDirectEdit — a caller that may write only what it was granted", () => {
  const holder = roster(entry("pi-grant-abcdef0123456789"));
  const SPECS = "/repo/.claude/specs/run";
  const writes = (target: string, ports: Partial<DirectEditPorts>, armed: () => boolean = orchestrating) => shouldBlockDirectEdit(
    "write", sNoActive, armed, holder, { caller: SESSION_ROSTER, reach: "granted", locateEdit: () => ({ repository: resolvedRepository("/repo"), targets: resolvedTargets(target) }), ...ports });
  const scoped = { grantScope: (): WriteGrantScope => ({ kind: "resolved", dirs: [SPECS] }) };
  const inTree = { attemptTree: (): AttemptWriteTree => ({ kind: "resolved", worktree: "/repo/.pi/worktrees/agent-1", mainTree: "/repo" }) };

  it("writes there, and nowhere outside the guarded area either", () => {
    expect(writes(`${SPECS}/a.md`, scoped).kind).toBe("allow");
    expect(writes("/repo/.pi/worktrees/agent-1/src/x.ts", inTree).kind).toBe("allow");
    for (const target of ["/home/me/.claude/settings.json", "/scratch/x.md", "/repo/src/x.ts", "/repo/.claude/retros/a.md"])
      for (const ports of [scoped, inTree]) expect(writes(target, ports).kind).toBe("block");
    // What no orchestration is concerned with, another caller may write beside its grant.
    for (const target of ["/scratch/x.md", "/repo/.claude/retros/a.md"]) expect(writes(target, { ...scoped, reach: "guarded-area" }).kind).toBe("allow");
  });

  it("is still confined when the graph is gone, and writes nothing on a grant that names no place", () => {
    expect(writes("/scratch/x.md", scoped, () => false).kind).toBe("block");
    expect(writes(`${SPECS}/a.md`, {})).toMatchObject({ kind: "block", message: expect.stringContaining("says where it may write") });
  });
});

describe("shouldBlockDirectEdit — scoped write-grant confinement (Pi phase/panel writers)", () => {
  // A Pi phase agent holds a minted grant: the roster admits it, then core
  // confines every target inside the guarded area to the grant's dirs.
  const SPECS = "/repo/.claude/specs/2026-08-12-foo";
  const grantHolder = roster(entry("pi-grant-abcdef0123456789"));
  const scope: WriteGrantScope = { kind: "resolved", dirs: [SPECS] };
  const site = (targets: EditTargets): (() => EditSite) => () => ({ repository: resolvedRepository("/repo"), targets });
  const decide = (targets: EditTargets, grantScope: WriteGrantScope = scope, rosterProbe = grantHolder) =>
    shouldBlockDirectEdit("write", sNoActive, orchestrating, rosterProbe, { locateEdit: site(targets), grantScope: () => grantScope });

  it("admits targets strictly below a granted dir, nested ones included", () => {
    expect(decide(resolvedTargets(`${SPECS}/spec.md`)).kind).toBe("allow");
    expect(decide(resolvedTargets(`${SPECS}/nested/x.md`, `${SPECS}/spec.md`)).kind).toBe("allow");
  });

  it("refuses a target outside the scope, naming it and the allowed scope", () => {
    const result = decide(resolvedTargets("/repo/README.md"));
    expect(result.kind).toBe("block");
    if (result.kind === "block") {
      expect(result.message).toContain("write target /repo/README.md is outside the granted artifact scope");
      expect(result.message).toContain(`Allowed write scope: ${SPECS}`);
    }
  });

  it("one escaping target refuses the whole batch", () => {
    expect(decide(resolvedTargets(`${SPECS}/spec.md`, "/repo/.claude/specs/other.md")).kind).toBe("block");
  });

  it("the scope dir itself, a sibling sharing its prefix, and a `..` escape are outside", () => {
    expect(decide(resolvedTargets(SPECS)).kind).toBe("block");
    expect(decide(resolvedTargets(`${SPECS}-other/x.md`)).kind).toBe("block");
    expect(decide(resolvedTargets(`${SPECS}/../../state/active_task_graph.json`)).kind).toBe("block");
  });

  it("unresolved targets fail closed with the shell's reason", () => {
    const result = decide(unresolvedTargets("edit 2 path is not a string"));
    expect(result.kind).toBe("block");
    if (result.kind === "block") {
      expect(result.message).toContain("cannot verify every write target for a scoped phase-agent write grant: edit 2 path is not a string");
    }
  });

  it("an unresolved scope refuses every guarded write, even one a resolved scope would admit", () => {
    const result = decide(resolvedTargets(`${SPECS}/spec.md`), { kind: "unresolved", reason: "cannot canonicalize scope dir x" });
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain("cannot verify the scoped phase-agent write grant's scope: cannot canonicalize scope dir x");
  });

  it("governs only writes inside the guarded area: an outside write passes, scope or not", () => {
    expect(decide(resolvedTargets("/scratch/notes.md")).kind).toBe("allow");
    expect(decide(resolvedTargets("/scratch/notes.md"), { kind: "unresolved", reason: "x" }).kind).toBe("allow");
  });

  it("a protected Loom directory is never outside: the scope still confines it", () => {
    const result = decide(resolvedTargets(`${PROTECTED}/machines/specify-agent.json`));
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain("outside the granted artifact scope");
  });

  it("never widens admission: an unadmitted session keeps the generic refusal", () => {
    const result = decide(resolvedTargets(`${SPECS}/spec.md`), scope, noRoster);
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain("Direct edits not allowed");
  });

  it("no scope (an unscoped grant or ungranted session) leaves the admission as decided", () => {
    const target = site(resolvedTargets("/repo/src/x.ts"));
    expect(shouldBlockDirectEdit("write", sNoActive, orchestrating, grantHolder, { locateEdit: target }).kind).toBe("allow");
    expect(shouldBlockDirectEdit("write", sNoActive, orchestrating, grantHolder, { locateEdit: target, grantScope: () => undefined }).kind)
      .toBe("allow");
  });

  it("the scope port is consulted only for an admitted write placed inside", () => {
    const probe = vi.fn(() => scope);
    const port = { grantScope: probe };
    shouldBlockDirectEdit("write", sNoActive, orchestrating, grantHolder, { locateEdit: site(resolvedTargets("/scratch/x.md")), ...port });
    shouldBlockDirectEdit("write", sNoActive, orchestrating, noRoster, { locateEdit: site(resolvedTargets(`${SPECS}/spec.md`)), ...port });
    shouldBlockDirectEdit("Bash", sNoActive, orchestrating, grantHolder, port);
    shouldBlockDirectEdit("write", sNoActive, () => false, grantHolder, port);
    expect(probe).not.toHaveBeenCalled();
    shouldBlockDirectEdit("write", sNoActive, orchestrating, grantHolder, { locateEdit: site(resolvedTargets(`${SPECS}/spec.md`)), ...port });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  const segment = fc.stringMatching(/^[A-Za-z0-9_-]{1,8}$/);
  const absoluteDir = fc.array(segment, { minLength: 1, maxLength: 4 }).map((parts) => `/repo/${parts.join("/")}`);
  const scopeOf = (dir: string): WriteGrantScope => ({ kind: "resolved", dirs: [dir] });

  it("property: every target strictly below a granted dir is admitted", () => {
    fc.assert(fc.property(absoluteDir, fc.array(segment, { minLength: 1, maxLength: 4 }), (dir, below) => {
      expect(decide(resolvedTargets(`${dir}/${below.join("/")}`), scopeOf(dir)).kind).toBe("allow");
    }));
  });

  it("property: a sibling sharing a granted dir as a string prefix is refused", () => {
    fc.assert(fc.property(absoluteDir, segment, fc.array(segment, { maxLength: 3 }), (dir, suffix, below) => {
      expect(decide(resolvedTargets([`${dir}${suffix}`, ...below].join("/")), scopeOf(dir)).kind).toBe("block");
    }));
  });
});

describe("sessionOrchestratedRepository — which graphs armed this session (shared by both harnesses)", () => {
  const session = sessionIdOf(`armed-${process.pid}`);
  const protectedDirectories = ["/loom-protected"] as const;
  /** Every line the resolver announced through the harness's sink. */
  let announced: string[] = [];
  beforeEach(() => { announced = []; });
  const ports = (over: Partial<SessionGraphPorts>): SessionGraphPorts => ({
    taskGraph: "/nowhere/.claude/state/active_task_graph.json",
    graphExists: () => false,
    sessionPointer: noSessionGraphPointer,
    announce: (line) => { announced.push(line); },
    protectedDirectories,
    ...over,
  });

  it("an unreadable pointer guards every target, announced through the harness sink — before any graph is probed", () => {
    const graphExists = vi.fn(() => true);
    const unreadable = (): SessionGraphPointer => ({ kind: "unreadable", reason: "pointer.task_graph: not canonical" });
    expect(sessionOrchestratedRepository(session, ports({ graphExists, sessionPointer: unreadable }))).toBe(UNRESOLVED);
    expect(announced).toEqual(["cannot read the session TaskGraph pointer: pointer.task_graph: not canonical — guarding every target"]);
    expect(graphExists).not.toHaveBeenCalled();
  });

  it("no existing graph and no pointer resolves nothing, silently", () => {
    expect(sessionOrchestratedRepository(session, ports({}))).toBe(UNRESOLVED);
    expect(announced).toEqual([]);
  });

  it("a session without a parseable id consults no pointer", () => {
    const pointer = vi.fn((): SessionGraphPointer => ({ kind: "unreadable", reason: "x" }));
    expect(sessionOrchestratedRepository(null, ports({ sessionPointer: pointer }))).toBe(UNRESOLVED);
    expect(pointer).not.toHaveBeenCalled();
    expect(announced).toEqual([]);
  });

  it("the pointer port receives the branded session id", () => {
    const pointer = vi.fn((): SessionGraphPointer => ({ kind: "absent" }));
    sessionOrchestratedRepository(session, ports({ sessionPointer: pointer }));
    expect(pointer).toHaveBeenCalledWith(session);
  });

  it("liveSessionRepository asks about the TaskGraph its harness names, not this process's", () => {
    const graphExists = vi.fn(() => false);
    const taskGraph = "/session/.pi/state/active_task_graph.json";
    const repository = liveSessionRepository(session, taskGraph, { graphExists, sessionPointer: noSessionGraphPointer, announce: () => {} });
    expect(repository).toBe(UNRESOLVED);
    expect(graphExists.mock.calls).toEqual([[taskGraph]]);
  });

  describe("against real Git working trees", () => {
    const base = canonicalTempDir("loom-armed-git-");
    const own = join(base, "own");
    const pointed = join(base, "pointed");
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: base,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      stdio: "pipe",
    });
    const graphIn = (repo: string) => join(repo, ".claude", "state", "active_task_graph.json");

    beforeAll(() => {
      for (const repo of [own, pointed]) {
        git("init", "-q", repo);
        mkdirSync(join(repo, ".claude", "state"), { recursive: true });
        writeFileSync(graphIn(repo), "{}");
      }
    });
    afterAll(() => { rmSync(base, { recursive: true, force: true }); });

    const pointerTo = (repo: string) => (): SessionGraphPointer => ({ kind: "names", graphPath: graphIn(repo) });

    it("unions the cwd-resolved graph's repository with the pointed graph's repository", () => {
      const repository = sessionOrchestratedRepository(session, ports({
        taskGraph: graphIn(own), graphExists: () => true, sessionPointer: pointerTo(pointed),
      }));
      expect(repository).toMatchObject({ kind: "resolved", roots: [own, pointed] });
    });

    it("a missing cwd-resolved graph contributes nothing: only the pointed repository is guarded", () => {
      const repository = sessionOrchestratedRepository(session, ports({ sessionPointer: pointerTo(pointed) }));
      expect(repository).toMatchObject({ kind: "resolved", roots: [pointed] });
    });

    it("Claude Code's pointer-free source resolves the cwd-resolved graph alone", () => {
      const repository = sessionOrchestratedRepository(session, ports({ taskGraph: graphIn(own), graphExists: () => true }));
      expect(repository).toMatchObject({ kind: "resolved", roots: [own] });
    });
  });
});

describe("sessionGraphPointerFile — the Pi pointer adapter", () => {
  const originalSubagentDir = process.env.LOOM_SUBAGENT_DIR;
  const dir = canonicalTempDir("loom-pointer-file-");
  const session = sessionIdOf(`pointer-${process.pid}`);
  const pointerPath = join(dir, `${session}.task_graph`);

  beforeEach(() => { process.env.LOOM_SUBAGENT_DIR = dir; });
  afterEach(() => {
    rmSync(pointerPath, { recursive: true, force: true });
    if (originalSubagentDir === undefined) delete process.env.LOOM_SUBAGENT_DIR;
    else process.env.LOOM_SUBAGENT_DIR = originalSubagentDir;
  });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  it("no pointer file is absent", () => {
    expect(sessionGraphPointerFile(session)).toEqual({ kind: "absent" });
  });

  it("one exact canonical absolute path names that graph", () => {
    writeFileSync(pointerPath, "/repo/.claude/state/active_task_graph.json");
    expect(sessionGraphPointerFile(session)).toEqual({ kind: "names", graphPath: "/repo/.claude/state/active_task_graph.json" });
  });

  it.each([
    ["a relative path", "repo/graph.json"],
    ["trailing whitespace", "/repo/graph.json\n"],
    ["a non-normal path", "/repo/../graph.json"],
    ["empty bytes", ""],
  ])("%s is unreadable — persisted authority is never repaired", (_label, bytes) => {
    writeFileSync(pointerPath, bytes);
    expect(sessionGraphPointerFile(session)).toMatchObject({ kind: "unreadable" });
  });

  it("a read failure other than ENOENT (a directory) is unreadable, naming the cause", () => {
    mkdirSync(pointerPath);
    const pointer = sessionGraphPointerFile(session);
    expect(pointer.kind).toBe("unreadable");
    if (pointer.kind === "unreadable") expect(pointer.reason).toContain(`cannot read ${pointerPath}`);
  });
});

describe("block-direct-edits handler — guard scope (end-to-end, canonical layout without Git)", () => {
  const originalStatePath = process.env.LOOM_STATE_PATH;
  const project = canonicalTempDir("loom-scope-repo-");
  const sibling = `${project}-other`;
  const elsewhere = canonicalTempDir("loom-scope-elsewhere-");

  beforeEach(() => {
    mkdirSync(join(project, ".claude", "state"), { recursive: true });
    mkdirSync(join(project, "src"), { recursive: true });
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(project, ".claude", "state", "active_task_graph.json"), "{}");
    process.env.LOOM_STATE_PATH = join(project, ".claude", "state", "active_task_graph.json");
  });

  afterEach(() => {
    if (originalStatePath === undefined) delete process.env.LOOM_STATE_PATH;
    else process.env.LOOM_STATE_PATH = originalStatePath;
  });

  afterAll(() => {
    for (const dir of [project, sibling, elsewhere]) rmSync(dir, { recursive: true, force: true });
  });

  const parentWrite = (filePath: string | undefined, cwd = project) => blockDirectEdits(JSON.stringify({
    tool_name: "Write",
    session_id: sNoActive,
    cwd,
    tool_input: filePath === undefined ? {} : { file_path: filePath },
  }), []);

  it("a file inside the repository is blocked for the parent", async () => {
    const result = await parentWrite(join(project, "src", "x.ts"));
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain("Direct edits not allowed");
    expect((await parentWrite("src/relative.ts")).kind).toBe("block");
  });

  it("a sibling directory sharing the root's prefix is outside", async () => {
    expect((await parentWrite(join(sibling, "x.ts"))).kind).toBe("allow");
  });

  it("a scratchpad path (not-yet-existing, nested) is outside", async () => {
    expect((await parentWrite(join(elsewhere, "scratchpad", "deep", "notes.md"))).kind).toBe("allow");
    expect((await parentWrite("relative-notes.md", elsewhere)).kind).toBe("allow");
  });

  it("a symlink inside the repository pointing out is judged by its realpath — outside", async () => {
    const link = join(project, "out-link");
    rmSync(link, { force: true });
    symlinkSync(elsewhere, link);
    expect((await parentWrite(join(link, "x.ts"))).kind).toBe("allow");
  });

  it("a path through a symlinked directory into the repository is judged by its realpath — inside", async () => {
    const link = join(elsewhere, "in-link");
    rmSync(link, { force: true });
    symlinkSync(project, link);
    expect((await parentWrite(join(link, "src", "x.ts"))).kind).toBe("block");
  });

  it("an uncanonicalisable target (dangling symlink) stays guarded even outside the repository", async () => {
    const dangling = join(elsewhere, "dangling");
    rmSync(dangling, { force: true });
    symlinkSync(join(elsewhere, "missing-target"), dangling);
    expect((await parentWrite(dangling)).kind).toBe("block");
  });

  it("a write naming no target stays guarded", async () => {
    expect((await parentWrite(undefined)).kind).toBe("block");
  });

  it("a LOOM_STATE_PATH override at no documented layout and outside Git guards every target, announced", async () => {
    const odd = join(elsewhere, "state", "graph.json");
    mkdirSync(join(elsewhere, "state"), { recursive: true });
    writeFileSync(odd, "{}");
    process.env.LOOM_STATE_PATH = odd;
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect((await parentWrite(join(sibling, "x.ts"))).kind).toBe("block");
      expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toContain("guarding every target");
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("orchestratedRepositoryOf / canonicalEditTargets — Git working trees", () => {
  const base = canonicalTempDir("loom-scope-git-");
  const repo = join(base, "repo");
  const worktree = join(base, "repo-fix");
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: base,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    stdio: "pipe",
  });

  beforeAll(() => {
    git("init", "-q", repo);
    git("-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init");
    git("-C", repo, "worktree", "add", "-q", worktree);
    git("-C", repo, "worktree", "add", "-q", join(repo, ".claude", "worktrees", "nested"));
    mkdirSync(join(repo, ".claude", "state"), { recursive: true });
    writeFileSync(join(repo, ".claude", "state", "active_task_graph.json"), "{}");
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  // Not yet created: canonicalised through its nearest existing ancestor.
  const subagents = join(base, "subagents");
  const graph = () => join(repo, ".claude", "state", "active_task_graph.json");

  it("derives the root from the Git working tree holding the graph, and carries the canonical protected dirs", () => {
    expect(orchestratedRepositoryOf([graph()], [subagents]))
      .toEqual({ kind: "resolved", roots: [repo], protectedRoots: [subagents] });
  });

  it("canonicalises a symlinked protected directory to its real location, deduplicated", () => {
    const real = join(base, "real-subagents");
    const link = join(base, "linked-subagents");
    mkdirSync(real, { recursive: true });
    rmSync(link, { force: true });
    symlinkSync(real, link);
    expect(orchestratedRepositoryOf([graph()], [link, real]))
      .toEqual({ kind: "resolved", roots: [repo], protectedRoots: [real] });
  });

  it("an uncanonicalisable protected directory guards every target, announced", () => {
    const dangling = join(base, "dangling-subagents");
    rmSync(dangling, { force: true });
    symlinkSync(join(base, "missing"), dangling);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(orchestratedRepositoryOf([graph()], [dangling])).toBe(UNRESOLVED);
      expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toContain("cannot canonicalize protected directory");
    } finally {
      stderr.mockRestore();
    }
  });

  it("another worktree of the same repository is outside; the orchestrated checkout and nested worktrees are inside", () => {
    const repository = orchestratedRepositoryOf([graph()], [subagents]);
    const place = (path: string, cwd: string = base) => editPlacement(repository, canonicalEditTargets([path], cwd)).kind;
    expect(place(join(worktree, "engine", "src", "x.ts"))).toBe("outside");
    expect(place("engine/src/x.ts", worktree)).toBe("outside");
    expect(place(join(repo, "engine", "src", "x.ts"))).toBe("inside");
    expect(place(join(repo, ".claude", "worktrees", "nested", "x.ts"))).toBe("inside");
    expect(place(join(subagents, "s.evidence.jsonl"))).toBe("inside");
  });

  it("no armed graph resolves nothing, silently — every target stays guarded", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(orchestratedRepositoryOf([], [subagents])).toBe(UNRESOLVED);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
    expect(canonicalEditTargets([], base)).toEqual({ kind: "unresolved", reason: "the call names no write target" });
  });
});

describe("block-direct-edits handler — protected directories outside the repository (end-to-end)", () => {
  // LOOM_SUBAGENT_DIR and LOOM_MACHINES_DIR re-pointed at temp dirs OUTSIDE
  // the orchestrated repository — the default layout's shape, hermetically.
  const originalEnv = {
    LOOM_STATE_PATH: process.env.LOOM_STATE_PATH,
    LOOM_SUBAGENT_DIR: process.env.LOOM_SUBAGENT_DIR,
    LOOM_MACHINES_DIR: process.env.LOOM_MACHINES_DIR,
  };
  const project = canonicalTempDir("loom-protected-repo-");
  const subagents = canonicalTempDir("loom-protected-subagents-");
  const machines = canonicalTempDir("loom-protected-machines-");
  const scratch = canonicalTempDir("loom-protected-scratch-");

  beforeEach(() => {
    mkdirSync(join(project, ".claude", "state"), { recursive: true });
    writeFileSync(join(project, ".claude", "state", "active_task_graph.json"), "{}");
    process.env.LOOM_STATE_PATH = join(project, ".claude", "state", "active_task_graph.json");
    process.env.LOOM_SUBAGENT_DIR = subagents;
    process.env.LOOM_MACHINES_DIR = machines;
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  afterAll(() => {
    for (const dir of [project, subagents, machines, scratch]) rmSync(dir, { recursive: true, force: true });
  });

  const parentWrite = (filePath: string) => blockDirectEdits(JSON.stringify({
    tool_name: "Write",
    session_id: sNoActive,
    cwd: project,
    tool_input: { file_path: filePath },
  }), []);

  it.each([
    [`${sNoActive}.evidence.jsonl`, "the evidence ledger"],
    [`${sNoActive}.active`, "the active roster"],
    [`${sNoActive}.machine`, "a machine binding"],
    [`${sNoActive}.task_graph`, "the TaskGraph pointer"],
  ])("a parent Write to <subagentDir>/%s (%s) is blocked", async (name) => {
    const result = await parentWrite(join(subagents, name));
    expect(result.kind).toBe("block");
    if (result.kind === "block") expect(result.message).toContain("Direct edits not allowed");
  });

  it("a parent Write into the machine-definitions dir is blocked", async () => {
    expect((await parentWrite(join(machines, "code-implementer-agent.json"))).kind).toBe("block");
  });

  it("a protected directory reached through a symlink is judged by its realpath — blocked", async () => {
    const link = join(scratch, "subagents-link");
    rmSync(link, { force: true });
    symlinkSync(subagents, link);
    expect((await parentWrite(join(link, `${sNoActive}.evidence.jsonl`))).kind).toBe("block");
  });

  it("a scratch path outside the repository and every protected directory is still allowed", async () => {
    expect((await parentWrite(join(scratch, "notes", "plan.md"))).kind).toBe("allow");
  });
});
