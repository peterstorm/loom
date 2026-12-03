/**
 * Agent Liveness (ADR-0123): every roster entry is judged from the evidence
 * its own harness leaves into live, gone or unknown, and unknown never holds
 * forever: once the entry's own heartbeat is silent past the horizon it is
 * gone as `silent`. A process proven running is never judged by silence.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  DEAD_ENTRY_GRACE_MS,
  SILENCE_HORIZON_MS,
  judgeAgentLiveness,
  lastTranscriptRecord,
  parseHostIdentity,
  renderHostIdentity,
  type AgentEvidence,
  type AgentLiveness,
  type HostProcessObservation,
  type TranscriptEnding,
  type TranscriptObservation,
} from "../../src/core/roster-liveness";

const GRACE = DEAD_ENTRY_GRACE_MS;
const HORIZON = SILENCE_HORIZON_MS;
const HOST = { pid: 4242, start: "98765" } as const;

const claude = (transcript: TranscriptObservation, enrolledForMs = GRACE * 10, silentMs = 0): AgentEvidence =>
  ({ kind: "claude-code", transcript, enrolledForMs, silentMs });
const hosted = (process: HostProcessObservation, silentMs = 0): AgentEvidence => ({ kind: "hosted", host: HOST, process, silentMs });
const present = (lastRecord: TranscriptEnding, idleMs: number): TranscriptObservation => ({ kind: "present", lastRecord, idleMs });
const kindOf = (evidence: AgentEvidence): AgentLiveness["kind"] => judgeAgentLiveness(evidence).kind;
const reasonOf = (evidence: AgentEvidence): string | null => {
  const judged = judgeAgentLiveness(evidence);
  return judged.kind === "gone" ? judged.reason : null;
};

describe("judgeAgentLiveness — examples", () => {
  it.each<[string, AgentEvidence, AgentLiveness["kind"], string | null]>([
    ["a Claude agent with no transcript, enrolled past the grace", claude({ kind: "absent" }, GRACE), "gone", "never-started"],
    ["a Claude agent with no transcript, enrolled moments ago", claude({ kind: "absent" }, GRACE - 1), "unknown", null],
    ["a quiet transcript ending in an API error", claude(present("api-error", GRACE)), "gone", "aborted"],
    ["a transcript that ended in an API error moments ago", claude(present("api-error", GRACE - 1)), "unknown", null],
    ["a quiet transcript ending in its SubagentStop record", claude(present("subagent-stop", GRACE)), "gone", "stopped"],
    ["a quiet transcript ending in the interrupt marker", claude(present("interrupted", GRACE)), "gone", "interrupted"],
    ["a quiet transcript with no record", claude(present("none", GRACE)), "gone", "never-started"],
    ["a long-running agent whose transcript was written a minute ago", claude(present("other", 60_000)), "live", null],
    ["a long-running agent silent for most of the horizon", claude(present("other", HORIZON - 1)), "live", null],
    ["a transcript silent past the horizon with no ending", claude(present("other", HORIZON)), "gone", "silent"],
    ["an unreadable transcript in a busy session", claude({ kind: "unknown" }, GRACE * 10, 1_000), "unknown", null],
    ["an unreadable transcript in a session silent past the horizon", claude({ kind: "unknown" }, GRACE * 10, HORIZON), "gone", "silent"],
    ["a hosted entry whose process runs, silent for a day", hosted({ kind: "running" }, HORIZON * 24), "live", null],
    ["a hosted entry whose process exited a moment ago", hosted({ kind: "exited" }), "gone", "host-exited"],
    ["a hosted entry whose process cannot be observed", hosted({ kind: "unobservable", reason: "EPERM" }), "unknown", null],
    ["a hosted entry unobservable past the horizon", hosted({ kind: "unobservable", reason: "EPERM" }, HORIZON), "gone", "silent"],
    ["an entry of no recognised harness in a live session", { kind: "unrecognised", silentMs: 5_000 }, "unknown", null],
    ["an entry of no recognised harness in a session dead past the horizon", { kind: "unrecognised", silentMs: HORIZON }, "gone", "silent"],
  ])("%s", (_case, evidence, kind, reason) => {
    expect(kindOf(evidence)).toBe(kind);
    expect(reasonOf(evidence)).toBe(reason);
  });
});

describe("lastTranscriptRecord reads the interrupt marker", () => {
  const record = (value: unknown) => `${JSON.stringify(value)}\n`;
  it.each<[string, string, TranscriptEnding]>([
    ["the marker as one text part", record({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }), "interrupted"],
    ["the tool-use marker", record({ type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } }), "interrupted"],
    ["the marker as string content", record({ type: "user", message: { content: "[Request interrupted by user]" } }), "interrupted"],
    ["the marker quoted inside other text", record({ type: "user", message: { content: [{ type: "text", text: "he said [Request interrupted by user]" }] } }), "other"],
    ["the marker beside another part", record({ type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user]" }, { type: "text", text: "go on" }] } }), "other"],
    ["the marker from the assistant", record({ type: "assistant", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } }), "other"],
    ["work after the marker", `${record({ type: "user", message: { content: "[Request interrupted by user]" } })}${record({ type: "assistant", message: { content: [] } })}`, "other"],
  ])("%s", (_case, lines, expected) => {
    expect(lastTranscriptRecord(lines)).toBe(expected);
  });
});

const anyTranscript: fc.Arbitrary<TranscriptObservation> = fc.oneof(
  fc.constant({ kind: "absent" as const }),
  fc.constant({ kind: "unknown" as const }),
  fc.record({
    kind: fc.constant("present" as const),
    lastRecord: fc.constantFrom<TranscriptEnding>("none", "api-error", "subagent-stop", "interrupted", "other"),
    idleMs: fc.nat({ max: HORIZON * 3 }),
  }),
);
const anyProcess: fc.Arbitrary<HostProcessObservation> = fc.oneof(
  fc.constant({ kind: "running" as const }),
  fc.constant({ kind: "exited" as const }),
  fc.string().map((reason) => ({ kind: "unobservable" as const, reason })),
);
const anySilence = fc.nat({ max: HORIZON * 3 });
const anyEvidence: fc.Arbitrary<AgentEvidence> = fc.oneof(
  fc.record({ kind: fc.constant("hosted" as const), host: fc.constant(HOST), process: anyProcess, silentMs: anySilence }),
  fc.record({ kind: fc.constant("claude-code" as const), transcript: anyTranscript, enrolledForMs: anySilence, silentMs: anySilence }),
  fc.record({ kind: fc.constant("unrecognised" as const), silentMs: anySilence }),
);

/** The same evidence with every clock it carries advanced by `byMs`: the agent wrote nothing since. */
function aged(evidence: AgentEvidence, byMs: number): AgentEvidence {
  switch (evidence.kind) {
    case "hosted":
    case "unrecognised":
      return { ...evidence, silentMs: evidence.silentMs + byMs };
    case "claude-code":
      return {
        ...evidence,
        enrolledForMs: evidence.enrolledForMs + byMs,
        silentMs: evidence.silentMs + byMs,
        transcript: evidence.transcript.kind === "present"
          ? { ...evidence.transcript, idleMs: evidence.transcript.idleMs + byMs }
          : evidence.transcript,
      };
    default: {
      const unreachable: never = evidence;
      return unreachable;
    }
  }
}

describe("judgeAgentLiveness — properties", () => {
  it("unknown never holds forever: an agent that writes nothing for a horizon is no longer unknown", () => {
    fc.assert(fc.property(anyEvidence, (evidence) => {
      expect(kindOf(aged(evidence, HORIZON))).not.toBe("unknown");
    }));
  });

  it("silence never revives: once gone, an agent that writes nothing more stays gone", () => {
    fc.assert(fc.property(anyEvidence, fc.nat({ max: HORIZON * 3 }), (evidence, byMs) => {
      fc.pre(kindOf(evidence) === "gone");
      expect(judgeAgentLiveness(aged(evidence, byMs))).toEqual(judgeAgentLiveness(evidence));
    }));
  });

  it("a running host process is live however long its session is silent", () => {
    fc.assert(fc.property(anySilence, (silentMs) => {
      expect(kindOf(hosted({ kind: "running" }, silentMs))).toBe("live");
    }));
  });

  it("a Claude agent that wrote within the grace is never gone", () => {
    fc.assert(fc.property(anyTranscript, anySilence, (transcript, silentMs) => {
      fc.pre(transcript.kind === "present" && transcript.idleMs < GRACE);
      expect(kindOf(claude(transcript, 0, silentMs))).not.toBe("gone");
    }));
  });
});

describe("the host column codec", () => {
  it("round-trips every identity it renders", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 4_194_304 }),
      fc.option(fc.bigInt({ min: 0n, max: 10n ** 19n }).map(String), { nil: null }),
      (pid, start) => {
        expect(parseHostIdentity(renderHostIdentity({ pid, start }))).toEqual({ pid, start });
      },
    ));
  });

  it.each(["", "host:", "host:0:1", "host:12", "host:12:abc", "host:-1:-", "pi-grant-7", "host:12:-:extra"])(
    "refuses %j", (text) => {
      expect(parseHostIdentity(text)).toBeNull();
    },
  );
});
