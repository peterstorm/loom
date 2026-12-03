/**
 * loom#198, Cause 5: a roster entry with no running agent behind it no longer
 * vetoes quiescence forever, and the next SubagentStart removes it. Three
 * kinds are dead: an agent that never started (a spawn the harness refused
 * after SubagentStart: no transcript anywhere under the configuration
 * directory's projects, on a roster older than the grace period; or a
 * transcript that holds no record and has been quiet for the grace period),
 * an agent an API error aborted (a usage limit: its transcript ends in Claude
 * Code's API error record and has been quiet for the grace period), and an
 * agent that stopped but whose line outlived the stop (its transcript ends in
 * the SubagentStop hook record and has been quiet for the grace period).
 *
 * loom#227 (ADR-0123): every entry is judged by its own harness's evidence,
 * not only Claude Code's. A Pi entry names its host process, and is gone once
 * that process exits; an entry no harness evidence covers is unknown, and
 * gone once its whole session has been silent for the horizon. A roster line
 * damaged by a run of NUL bytes still reads, matches and is removed as the
 * line its agent wrote.
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEAD_ENTRY_GRACE_MS,
  SILENCE_HORIZON_MS,
  isClaudeCodeAgentId,
  lastTranscriptRecord,
  type TranscriptEnding,
  type TranscriptObservation,
} from "../../src/core/roster-liveness";
import {
  deadRosterEntries,
  markAgentActive,
  observeGraphActivity,
  readActiveAgentRoles,
  removeActiveAgent,
  rosterAgentId,
} from "../../src/machine/ledger";
import { graphSubagentActivity, subagentActiveRefusal } from "../../src/handlers/helpers/subagent-quiescence";
import { parseSessionId } from "../../src/machine/evidence";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const PHANTOM = "a0123456789abcdef";
const REAL = "afedcba9876543210";
const SESSION = "11111111-2222-3333-4444-555555555555";
const GRACE = DEAD_ENTRY_GRACE_MS;

const API_ERROR_RECORD = JSON.stringify({ type: "assistant", isApiErrorMessage: true, message: { content: [{ type: "text", text: "weekly limit" }] } });
const ASSISTANT_RECORD = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } });
/** The record Claude Code appends to a finished subagent's transcript once its SubagentStop hooks ran. */
const SUBAGENT_STOP_RECORD = JSON.stringify({
  type: "attachment",
  attachment: { type: "hook_success", hookName: "SubagentStop", hookEvent: "SubagentStop", stdout: "", stderr: "" },
  timestamp: "2026-11-30T07:01:44.656Z",
});
const HANDBACK_RECORD = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "Report delivered to your caller." }] } });

const ABSENT: TranscriptObservation = { kind: "absent" };
const present = (lastRecord: TranscriptEnding, idleMs: number): TranscriptObservation => ({ kind: "present", lastRecord, idleMs });

describe("isClaudeCodeAgentId", () => {
  it("knows Claude Code's opaque agent ids", () => {
    expect(isClaudeCodeAgentId(PHANTOM)).toBe(true);
    expect(isClaudeCodeAgentId("a0123")).toBe(false);
    expect(isClaudeCodeAgentId("A0123456789ABCDEF")).toBe(false);
  });
});

describe("lastTranscriptRecord", () => {
  it.each<[string, string, TranscriptEnding]>([
    ["an API error last", `${ASSISTANT_RECORD}\n${API_ERROR_RECORD}\n`, "api-error"],
    ["an API error last, before blank lines", `${API_ERROR_RECORD}\n\n  \n`, "api-error"],
    ["an API error followed by more work", `${API_ERROR_RECORD}\n${ASSISTANT_RECORD}\n`, "other"],
    ["an ordinary record last", `${ASSISTANT_RECORD}\n`, "other"],
    ["isApiErrorMessage that is not exactly true", `${JSON.stringify({ isApiErrorMessage: "true" })}\n`, "other"],
    ["an unparseable last line", `${API_ERROR_RECORD}\n{"type":`, "other"],
    ["a last line that is not an object", "true\n", "other"],
    ["a finished agent's handback, then its SubagentStop record", `${HANDBACK_RECORD}\n${SUBAGENT_STOP_RECORD}\n`, "subagent-stop"],
    ["a SubagentStop record followed by more work (a blocked stop, a resume)", `${SUBAGENT_STOP_RECORD}\n${ASSISTANT_RECORD}\n`, "other"],
    ["an attachment from another hook event", `${JSON.stringify({ type: "attachment", attachment: { hookEvent: "PostToolUse" } })}\n`, "other"],
    ["a SubagentStop hook event outside an attachment record", `${JSON.stringify({ type: "user", attachment: { hookEvent: "SubagentStop" } })}\n`, "other"],
    ["an attachment record whose attachment is not an object", `${JSON.stringify({ type: "attachment", attachment: "SubagentStop" })}\n`, "other"],
    ["nothing", "", "none"],
    ["only blank lines", "\n  \n\n", "none"],
  ])("%s: %s", (_case, wholeLines, expected) => {
    expect(lastTranscriptRecord(wholeLines)).toBe(expected);
  });
});

describe("the ledger ignores and removes dead roster entries", () => {
  const saved = { subagents: process.env.LOOM_SUBAGENT_DIR, config: process.env.CLAUDE_CONFIG_DIR };
  let root: string;
  let subagents: string;
  let config: string;
  let statePath: string;

  beforeEach(() => {
    root = canonicalTempDir("loom-roster-liveness-");
    subagents = join(root, "subagents");
    config = join(root, "claude-config");
    statePath = join(root, "project", ".claude", "state", "active_task_graph.json");
    mkdirSync(subagents, { recursive: true });
    mkdirSync(join(config, "projects", "-work-somewhere-else"), { recursive: true });
    process.env.LOOM_SUBAGENT_DIR = subagents;
    process.env.CLAUDE_CONFIG_DIR = config;
    writeFileSync(join(subagents, `${SESSION}.task_graph`), statePath);
  });
  afterEach(() => {
    if (saved.subagents === undefined) delete process.env.LOOM_SUBAGENT_DIR;
    else process.env.LOOM_SUBAGENT_DIR = saved.subagents;
    if (saved.config === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved.config;
    rmSync(root, { recursive: true, force: true });
  });

  const backdate = (path: string, ageMs: number) => {
    const at = new Date(Date.now() - ageMs);
    utimesSync(path, at, at);
  };
  const roster = (ids: readonly string[], ageMs: number) => {
    const path = join(subagents, `${SESSION}.active`);
    writeFileSync(path, ids.map((id) => `${id}\tgeneral-purpose\n`).join(""));
    backdate(path, ageMs);
    return path;
  };
  const transcriptFor = (agentId: string, text = `${ASSISTANT_RECORD}\n`, idleMs = 0) => {
    const directory = join(config, "projects", "-work-somewhere-else", SESSION, "subagents");
    mkdirSync(directory, { recursive: true });
    const path = join(directory, `agent-${agentId}.jsonl`);
    writeFileSync(path, text);
    backdate(path, idleMs);
  };
  /** The graph's activity, from one observation of its rosters. */
  const active = () => observeGraphActivity(statePath).kind;
  /** What holds the graph, or null when it is quiescent. */
  const holders = () => {
    const observed = observeGraphActivity(statePath);
    return observed.kind === "held" ? observed.holders : null;
  };
  const OLD = GRACE * 2;

  it("does not count a roster of agents that never started", () => {
    roster([PHANTOM], OLD);
    expect(active()).toBe("quiescent");
  });

  it("counts an agent whose transcript exists, even under another project's directory", () => {
    roster([PHANTOM], OLD);
    transcriptFor(PHANTOM);
    expect(active()).toBe("held");
  });

  it("does not count agents an API error aborted, once their transcripts are quiet", () => {
    roster([PHANTOM, REAL], OLD);
    transcriptFor(PHANTOM, `${ASSISTANT_RECORD}\n${API_ERROR_RECORD}\n`, OLD);
    transcriptFor(REAL, `${API_ERROR_RECORD}\n`, OLD);
    expect(active()).toBe("quiescent");
    expect(deadRosterEntries(SESSION, Date.now())).toEqual({
      entries: [{ agentId: PHANTOM, reason: "aborted" }, { agentId: REAL, reason: "aborted" }],
      all: true,
    });
  });

  it("counts an agent whose API error is recent, or that wrote again after it", () => {
    roster([PHANTOM], OLD);
    transcriptFor(PHANTOM, `${API_ERROR_RECORD}\n`, 1_000);
    expect(active()).toBe("held");
    transcriptFor(PHANTOM, `${API_ERROR_RECORD}\n${ASSISTANT_RECORD}\n`, OLD);
    expect(active()).toBe("held");
  });

  it("finds the API error at the end of a transcript longer than the tail it reads", () => {
    roster([PHANTOM], OLD);
    const filler = `${JSON.stringify({ type: "user", text: "x".repeat(10_000) })}\n`.repeat(20);
    transcriptFor(PHANTOM, `${filler}${API_ERROR_RECORD}\n`, OLD);
    expect(active()).toBe("quiescent");
    transcriptFor(PHANTOM, `${filler}${API_ERROR_RECORD}\n${filler}`, OLD);
    expect(active()).toBe("held");
  });

  it("counts a roster too young to judge, a non-Claude Code id, and a mixed roster", () => {
    roster([PHANTOM], 1_000);
    expect(active()).toBe("held");
    roster(["pi-grant-7"], OLD);
    expect(active()).toBe("held");
    roster([PHANTOM, REAL], OLD);
    transcriptFor(REAL);
    expect(active()).toBe("held");
  });

  it("counts the agent when the configuration has no projects directory to prove absence", () => {
    rmSync(join(config, "projects"), { recursive: true, force: true });
    roster([PHANTOM], OLD);
    expect(active()).toBe("held");
  });

  it("counts the agent when its transcript cannot be probed (a read fails other than by absence)", () => {
    writeFileSync(join(config, "projects", "a-file-not-a-directory"), "");
    roster([PHANTOM], OLD);
    expect(active()).toBe("held");
  });

  describe("a roster that cannot be stat'ed is placed by its TaskGraph pointer first", () => {
    const broken = "99999999-2222-3333-4444-555555555555";
    /** A self-referential roster link: every stat of it fails with ELOOP. */
    const brokenRoster = (pointer: string | null) => {
      const path = join(subagents, `${broken}.active`);
      symlinkSync(path, path);
      if (pointer !== null) writeFileSync(join(subagents, `${broken}.task_graph`), pointer);
    };

    it("sets it aside when its pointer names another TaskGraph, even one since deleted", () => {
      brokenRoster(join(root, "deleted-project", ".claude", "state", "active_task_graph.json"));
      expect(active()).toBe("quiescent");
    });

    it("fails closed when no pointer proves it foreign", () => {
      brokenRoster(null);
      expect(holders()).toMatch(
        new RegExp(`^the rosters cannot be judged: cannot stat roster ${broken}\\.active \\(.+\\), and no task-graph pointer places it on another graph$`),
      );
    });

    it("fails closed on the malformed pointer, which wins over the roster fault", () => {
      brokenRoster("relative/active_task_graph.json");
      expect(holders()).toMatch(new RegExp(`^the rosters cannot be judged: malformed task-graph pointer for ${broken}: `));
    });

    it("fails closed on the roster fault when its pointer names this TaskGraph", () => {
      brokenRoster(statePath);
      expect(holders()).toMatch(new RegExp(`^the rosters cannot be judged: cannot stat roster ${broken}\\.active \\(.+\\)$`));
    });
  });

  it("judges nothing for a roster whose session id does not parse, or that is empty", () => {
    expect(deadRosterEntries("bad session", Date.now())).toBeNull();
    roster([], OLD);
    expect(deadRosterEntries(SESSION, Date.now(), { transcript: () => ABSENT })).toBeNull();
  });

  describe("a bound roster it cannot judge holds the graph as itself, never as a forged agent", () => {
    const UNREPAIRED = /released once/u;

    it("names a roster whose session id does not parse, and the repair", () => {
      writeFileSync(join(subagents, "bad session.active"), `${PHANTOM}\tgeneral-purpose\n`);
      writeFileSync(join(subagents, "bad session.task_graph"), statePath);
      expect(holders()).toBe(`roster ${subagents}/bad session.active cannot be judged (its session id does not parse); repair or remove it`);
      expect(holders()).not.toMatch(UNREPAIRED);
    });

    it.skipIf(process.getuid?.() === 0)("names a roster whose entries cannot be read, and the repair", () => {
      const path = roster([PHANTOM], OLD);
      chmodSync(path, 0o000);
      try {
        expect(holders()).toMatch(new RegExp(`^roster ${subagents}/${SESSION}\\.active cannot be judged \\(cannot read active roster .*EACCES.*\\); repair or remove it$`, "u"));
        expect(deadRosterEntries(SESSION, Date.now())).toBeNull();
      } finally {
        chmodSync(path, 0o600);
      }
    });

    it("holds nothing for a roster of blank and NUL-damaged lines alone", () => {
      rawRoster(`\n${LOST_LINE}\n  \n`, OLD);
      expect(active()).toBe("quiescent");
    });

    it("never takes a session heartbeat it cannot stat for silence: the entry stays unknown, and says why", () => {
      rawRoster("pi-grant-7\n", SILENCE_HORIZON_MS * 2);
      backdate(join(subagents, `${SESSION}.task_graph`), SILENCE_HORIZON_MS * 2);
      const loop = join(subagents, `${SESSION}.cleanup`);
      symlinkSync(loop, loop);
      expect(holders()).toMatch(new RegExp(`^held by pi-grant-7 of ${SESSION}: unknown \\(no harness evidence; session heartbeat unreadable: cannot stat ${loop} \\(ELOOP`, "u"));
      expect(holders()).not.toMatch(UNREPAIRED);
      rmSync(loop);
      expect(active()).toBe("quiescent");
    });
  });

  it("asks the injected transcript observer, and names each dead entry's reason", () => {
    roster([PHANTOM, REAL, "afffffffffffffff0"], OLD);
    const observed = deadRosterEntries(SESSION, Date.now(), {
      transcript: (_session, agentId) =>
        agentId === PHANTOM ? ABSENT : agentId === REAL ? present("api-error", OLD) : present("other", OLD),
    });
    expect(observed).toEqual({
      entries: [{ agentId: PHANTOM, reason: "never-started" }, { agentId: REAL, reason: "aborted" }],
      all: false,
    });
  });

  it("removes dead entries when the next agent starts, keeping a live one", async () => {
    const path = roster([PHANTOM, REAL, "aeeeeeeeeeeeeeee0"], OLD);
    transcriptFor(REAL);
    transcriptFor("aeeeeeeeeeeeeeee0", `${API_ERROR_RECORD}\n`, OLD);
    await markAgentActive(parsedSession(), rosterAgentId("afffffffffffffff0"));
    expect(readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => line.split("\t")[0]))
      .toEqual([REAL, "afffffffffffffff0"]);
  });

  describe("entries of any harness are judged (loom#227)", () => {
    const PI_ROW = "call_chatcmpl-7f3a";
    const host = (pid: number) => `host:${pid}:-`;
    /** Every tracking file of the session, the heartbeat of last resort, last written `ageMs` ago. */
    const sessionSilentFor = (ageMs: number) => {
      backdate(join(subagents, `${SESSION}.active`), ageMs);
      backdate(join(subagents, `${SESSION}.task_graph`), ageMs);
    };

    it("counts a Pi row while the process that wrote it runs, however long its session is silent", () => {
      rawRoster(`${PI_ROW}\t\t${host(process.pid)}\n`, SILENCE_HORIZON_MS * 2);
      sessionSilentFor(SILENCE_HORIZON_MS * 2);
      expect(active()).toBe("held");
      expect(holders()).toContain(`${PI_ROW} of ${SESSION}: live (host process ${process.pid} is running`);
    });

    it("judges a Pi row gone once its host exits, and removes it when the next agent starts", async () => {
      const exited = 2 ** 22 + 7; // above Linux's pid_max default: no process holds it
      const path = rawRoster(`${PI_ROW}\t\t${host(exited)}\npi-grant-3\t\t${host(exited)}\n`, 1_000);
      expect(active()).toBe("quiescent");
      expect(deadRosterEntries(SESSION, Date.now())).toEqual({
        entries: [{ agentId: PI_ROW, reason: "host-exited" }, { agentId: "pi-grant-3", reason: "host-exited" }],
        all: true,
      });
      await markAgentActive(parsedSession(), rosterAgentId("afffffffffffffff0"));
      expect(readFileSync(path, "utf8")).toBe("afffffffffffffff0\n");
    });

    it("writes a hosted entry's host column, which an older reader skips past", async () => {
      await markAgentActive(parsedSession(), rosterAgentId("pi-grant-9"), null, { pid: process.pid, start: { kind: "unrecorded", why: "platform" } });
      const line = readFileSync(join(subagents, `${SESSION}.active`), "utf8");
      expect(line).toBe(`pi-grant-9\t\t${host(process.pid)}\n`);
      expect(readActiveAgentRoles(parsedSession())).toEqual([{ agentId: "pi-grant-9", agentType: null }]);
    });

    it("holds a row of no recognised harness while its session writes, and releases it once the session is silent for the horizon", () => {
      // The #227 roster: typeless Pi rows from before host columns, in a dead Pi session bound to the live graph.
      rawRoster(`${PI_ROW}\tcode-reviewer\ncall_chatcmpl-8b\tpr-test-analyzer\n`, 1_000);
      expect(active()).toBe("held");
      expect(holders()).toMatch(/unknown \(no harness evidence; session silent \d+s\).*roster .*\.active/u);
      expect(subagentActiveRefusal(graphSubagentActivity, statePath, "engine revision adoption")).toMatch(
        new RegExp(`^Engine revision adoption refused while a subagent is active for this TaskGraph \\(held by ${PI_ROW} of ${SESSION}: unknown .*roster ${subagents}/${SESSION}\\.active.*\\); wait for it to settle and retry$`, "u"),
      );
      sessionSilentFor(SILENCE_HORIZON_MS);
      expect(active()).toBe("quiescent");
      expect(holders()).toBeNull();
      expect(subagentActiveRefusal(graphSubagentActivity, statePath, "engine revision adoption")).toBeNull();
    });

    it("judges a Claude Code agent whose transcript ends in the interrupt marker gone once quiet", () => {
      roster([PHANTOM], OLD);
      transcriptFor(PHANTOM, `${ASSISTANT_RECORD}\n${JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } })}\n`, OLD);
      expect(deadRosterEntries(SESSION, Date.now())).toEqual({ entries: [{ agentId: PHANTOM, reason: "interrupted" }], all: true });
    });

    it("judges a long-running Claude Code agent live from its own transcript, at any roster age", () => {
      roster([PHANTOM], SILENCE_HORIZON_MS * 3);
      sessionSilentFor(SILENCE_HORIZON_MS * 3);
      transcriptFor(PHANTOM, `${ASSISTANT_RECORD}\n`, 30_000);
      expect(active()).toBe("held");
    });
  });

  const STOPPED = "a332014c4dcd20b0c";
  const parsedSession = () => {
    const session = parseSessionId(SESSION);
    if (session === null) throw new Error("fixture session id");
    return session;
  };
  /** A roster written byte for byte, so a test can lay down damage no writer would. */
  const rawRoster = (bytes: string, ageMs: number) => {
    const path = join(subagents, `${SESSION}.active`);
    writeFileSync(path, bytes);
    backdate(path, ageMs);
    return path;
  };
  /** One line of NUL bytes as long as a lost `<id>\t<role>\n` roster line. */
  const LOST_LINE = "\u0000".repeat(35);

  it("does not count agents whose transcript holds no record or ends in their SubagentStop record, once quiet", () => {
    roster([PHANTOM, STOPPED], OLD);
    transcriptFor(PHANTOM, "", OLD);
    transcriptFor(STOPPED, `${ASSISTANT_RECORD}\n${HANDBACK_RECORD}\n${SUBAGENT_STOP_RECORD}\n`, OLD);
    expect(active()).toBe("quiescent");
    expect(deadRosterEntries(SESSION, Date.now())).toEqual({
      entries: [{ agentId: PHANTOM, reason: "never-started" }, { agentId: STOPPED, reason: "stopped" }],
      all: true,
    });
  });

  it("counts an agent whose transcript was created or stopped moments ago", () => {
    roster([PHANTOM], OLD);
    transcriptFor(PHANTOM, "", 1_000);
    expect(active()).toBe("held");
    transcriptFor(PHANTOM, `${SUBAGENT_STOP_RECORD}\n`, 1_000);
    expect(active()).toBe("held");
    transcriptFor(PHANTOM, `${SUBAGENT_STOP_RECORD}\n${ASSISTANT_RECORD}\n`, OLD);
    expect(active()).toBe("held");
  });

  it("frees a session wedged by two interrupted spawns and a NUL-damaged line of a stopped agent", () => {
    // The roster a real session was left with: two agents interrupted at a
    // usage limit before their first record, and a finished agent whose line
    // sits behind the NUL bytes of a lost line, so its SubagentStop removal
    // never matched it.
    rawRoster(`${PHANTOM}\tcode-reviewer\n${REAL}\tsilent-failure-hunter\n${LOST_LINE}${STOPPED}\tcomment-analyzer\n`, OLD);
    transcriptFor(PHANTOM, "", OLD);
    transcriptFor(REAL, "", OLD);
    transcriptFor(STOPPED, `${HANDBACK_RECORD}\n${SUBAGENT_STOP_RECORD}\n`, OLD);
    expect(readActiveAgentRoles(parsedSession())).toEqual([
      { agentId: PHANTOM, agentType: "code-reviewer" },
      { agentId: REAL, agentType: "silent-failure-hunter" },
      { agentId: STOPPED, agentType: "comment-analyzer" },
    ]);
    expect(active()).toBe("quiescent");
  });

  it("removes a NUL-damaged line by its agent's id and writes the survivors back clean", async () => {
    const path = rawRoster(`${PHANTOM}\tcode-reviewer\n${LOST_LINE}${STOPPED}\tcomment-analyzer\n${LOST_LINE}`, OLD);
    await removeActiveAgent(parsedSession(), rosterAgentId(STOPPED));
    expect(readFileSync(path, "utf8")).toBe(`${PHANTOM}\tcode-reviewer\n`);
  });

  it("recognises a re-marked agent behind NUL damage as already on the roster", async () => {
    const path = rawRoster(`${LOST_LINE}${STOPPED}\tcomment-analyzer\n`, 1_000);
    transcriptFor(STOPPED);
    await expect(markAgentActive(parsedSession(), rosterAgentId(STOPPED))).resolves.toBe("already-owned");
    expect(readFileSync(path, "utf8")).toBe(`${LOST_LINE}${STOPPED}\tcomment-analyzer\n`);
  });

  it("reads every roster line as written, wherever runs of NUL bytes fall", () => {
    const agentIdArb = fc.stringMatching(/^a[0-9a-f]{16}$/u);
    const roleArb = fc.constantFrom("code-reviewer", "comment-analyzer", "code-implementer-agent");
    const nulRunArb = fc.integer({ min: 0, max: 40 }).map((n) => "\u0000".repeat(n));
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.tuple(agentIdArb, roleArb, nulRunArb), { selector: ([id]) => id, minLength: 1, maxLength: 6 }),
        nulRunArb,
        (lines, trailing) => {
          rawRoster(lines.map(([id, role, nuls]) => `${nuls}${id}\t${role}\n`).join("") + trailing, 1_000);
          expect(readActiveAgentRoles(parsedSession())).toEqual(lines.map(([agentId, agentType]) => ({ agentId, agentType })));
        },
      ),
      { numRuns: 200 },
    );
  });
});
