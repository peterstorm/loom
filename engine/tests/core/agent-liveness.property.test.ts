/**
 * Agent Liveness (ADR-0123): every roster entry is judged from the evidence
 * its own harness leaves into live, gone or unknown, and unknown never holds
 * forever: once the entry's own heartbeat is silent past the horizon it is
 * gone as `silent`. A process proven running is never judged by silence, and
 * a heartbeat that cannot be read is never taken for silence (it fails closed).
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
  describeAgentLiveness,
  type AgentEvidence,
  type AgentLiveness,
  type HostIdentity,
  type HostProcessObservation,
  type HostStart,
  type SessionSilence,
  type TranscriptEnding,
  type TranscriptObservation,
} from "../../src/core/roster-liveness";

const GRACE = DEAD_ENTRY_GRACE_MS;
const HORIZON = SILENCE_HORIZON_MS;
const HOST: HostIdentity = { pid: 4242, start: { kind: "recorded", ticks: "98765" } };
const UNGUARDED_HOST: HostIdentity = { pid: 4242, start: { kind: "unrecorded", why: "unreadable" } };

const silent = (ms: number): SessionSilence => ({ kind: "silent", ms });
const UNREADABLE_HEARTBEAT: SessionSilence = { kind: "unobservable", reason: "EACCES: permission denied" };
const claude = (transcript: TranscriptObservation, enrolledForMs = GRACE * 10, silence = silent(0)): AgentEvidence =>
  ({ kind: "claude-code", transcript, enrolledForMs, silence });
const hosted = (process: HostProcessObservation, silence = silent(0), host = HOST): AgentEvidence => ({ kind: "hosted", host, process, silence });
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
    ["an unreadable transcript in a busy session", claude({ kind: "unknown" }, GRACE * 10, silent(1_000)), "unknown", null],
    ["an unreadable transcript in a session silent past the horizon", claude({ kind: "unknown" }, GRACE * 10, silent(HORIZON)), "gone", "silent"],
    ["an unreadable transcript in a session whose heartbeat cannot be read", claude({ kind: "unknown" }, GRACE * 10, UNREADABLE_HEARTBEAT), "unknown", null],
    ["a session with no tracking file at all is silent forever", claude({ kind: "unknown" }, GRACE * 10, silent(Number.POSITIVE_INFINITY)), "gone", "silent"],
    ["a hosted entry whose process runs, silent for a day", hosted({ kind: "running" }, silent(HORIZON * 24)), "live", null],
    ["a hosted entry whose process exited a moment ago", hosted({ kind: "exited" }), "gone", "host-exited"],
    ["a hosted entry whose process cannot be observed", hosted({ kind: "unobservable", reason: "EPERM" }), "unknown", null],
    ["a hosted entry unobservable past the horizon", hosted({ kind: "unobservable", reason: "EPERM" }, silent(HORIZON)), "gone", "silent"],
    ["an entry of no recognised harness in a live session", { kind: "unrecognised", silence: silent(5_000) }, "unknown", null],
    ["an entry of no recognised harness in a session dead past the horizon", { kind: "unrecognised", silence: silent(HORIZON) }, "gone", "silent"],
    ["an entry of no recognised harness whose session heartbeat cannot be read", { kind: "unrecognised", silence: UNREADABLE_HEARTBEAT }, "unknown", null],
  ])("%s", (_case, evidence, kind, reason) => {
    expect(kindOf(evidence)).toBe(kind);
    expect(reasonOf(evidence)).toBe(reason);
  });

  it("says when a running host's pid reuse is unguarded, because its start time was never recorded", () => {
    expect(judgeAgentLiveness(hosted({ kind: "running" }))).toEqual({
      kind: "live", evidence: { kind: "host-running", pid: 4242, reuseGuarded: true },
    });
    const unguarded = judgeAgentLiveness(hosted({ kind: "running" }, silent(0), UNGUARDED_HOST));
    expect(unguarded).toEqual({ kind: "live", evidence: { kind: "host-running", pid: 4242, reuseGuarded: false } });
    expect(describeAgentLiveness(unguarded)).toBe(
      "live (host process 4242 is running; its start time was not recorded, so a process that reused the pid cannot be told apart)",
    );
  });

  it("names an unreadable heartbeat instead of a silence it never measured", () => {
    expect(describeAgentLiveness(judgeAgentLiveness({ kind: "unrecognised", silence: UNREADABLE_HEARTBEAT })))
      .toBe("unknown (no harness evidence; session heartbeat unreadable: EACCES: permission denied)");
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
const anyMs = fc.nat({ max: HORIZON * 3 });
const anySilence: fc.Arbitrary<SessionSilence> = anyMs.map(silent);
const anyHost: fc.Arbitrary<HostIdentity> = fc.constantFrom(HOST, UNGUARDED_HOST);
const anyEvidence: fc.Arbitrary<AgentEvidence> = fc.oneof(
  fc.record({ kind: fc.constant("hosted" as const), host: anyHost, process: anyProcess, silence: anySilence }),
  fc.record({ kind: fc.constant("claude-code" as const), transcript: anyTranscript, enrolledForMs: anyMs, silence: anySilence }),
  fc.record({ kind: fc.constant("unrecognised" as const), silence: anySilence }),
);

/** The same evidence, its session heartbeat unreadable. */
const heartbeatUnreadable = (evidence: AgentEvidence): AgentEvidence => ({ ...evidence, silence: UNREADABLE_HEARTBEAT });

const agedSilence = (silence: SessionSilence, byMs: number): SessionSilence =>
  silence.kind === "silent" ? silent(silence.ms + byMs) : silence;

/** The same evidence with every clock it carries advanced by `byMs`: the agent wrote nothing since. */
function aged(evidence: AgentEvidence, byMs: number): AgentEvidence {
  switch (evidence.kind) {
    case "hosted":
    case "unrecognised":
      return { ...evidence, silence: agedSilence(evidence.silence, byMs) };
    case "claude-code":
      return {
        ...evidence,
        enrolledForMs: evidence.enrolledForMs + byMs,
        silence: agedSilence(evidence.silence, byMs),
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
    fc.assert(fc.property(anySilence, anyHost, (silence, host) => {
      expect(kindOf(hosted({ kind: "running" }, silence, host))).toBe("live");
    }));
  });

  it("a Claude agent that wrote within the grace is never gone", () => {
    fc.assert(fc.property(anyTranscript, anySilence, (transcript, silence) => {
      fc.pre(transcript.kind === "present" && transcript.idleMs < GRACE);
      expect(kindOf(claude(transcript, 0, silence))).not.toBe("gone");
    }));
  });

  it("an unreadable heartbeat is never taken for silence: only the agent's own transcript can prove it silent", () => {
    fc.assert(fc.property(anyEvidence, fc.nat({ max: HORIZON * 3 }), (evidence, byMs) => {
      const aging = aged(heartbeatUnreadable(evidence), byMs);
      const judged = judgeAgentLiveness(aging);
      const silent = judged.kind === "gone" && judged.reason === "silent";
      const ownTranscript = aging.kind === "claude-code" && aging.transcript.kind === "present";
      expect(!silent || ownTranscript).toBe(true);
    }));
  });
});

describe("the host column codec", () => {
  const anyStart: fc.Arbitrary<HostStart> = fc.oneof(
    fc.bigInt({ min: 0n, max: 10n ** 19n }).map((ticks): HostStart => ({ kind: "recorded", ticks: String(ticks) })),
    fc.constantFrom<HostStart>({ kind: "unrecorded", why: "platform" }, { kind: "unrecorded", why: "unreadable" }),
  );

  it("round-trips every identity it renders", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 4_194_304 }), anyStart, (pid, start) => {
      expect(parseHostIdentity(renderHostIdentity({ pid, start }))).toEqual({ pid, start });
    }));
  });

  it("writes a distinct marker for each reason a start time is missing", () => {
    expect(renderHostIdentity({ pid: 7, start: { kind: "recorded", ticks: "12" } })).toBe("host:7:12");
    expect(renderHostIdentity({ pid: 7, start: { kind: "unrecorded", why: "platform" } })).toBe("host:7:-");
    expect(renderHostIdentity({ pid: 7, start: { kind: "unrecorded", why: "unreadable" } })).toBe("host:7:?");
  });

  it.each(["", "host:", "host:0:1", "host:12", "host:12:abc", "host:-1:-", "pi-grant-7", "host:12:-:extra", "host:12:??",
    "host:012:1", "host:12:-1", "host:99999999999:1", " host:12:1", "host:12:1 ", "HOST:12:1", "host:12:111111111111111111111"])(
    "refuses %j", (text) => {
      expect(parseHostIdentity(text)).toBeNull();
    },
  );
});
