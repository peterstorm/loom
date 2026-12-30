/**
 * The Problem Report (ADR-0178): the one parser of its content, the receipt
 * `helper report-problem` prints, and the ledger fact the recorder mints from
 * it, which the ledger-line parser re-proves.
 */
import { execFileSync } from "node:child_process";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_PROBLEM_STATEMENT_LENGTH,
  parseProblemReport,
  parseProblemReportFlags,
  parseProblemReportReceipt,
  parseReportedProblem,
  problemReportPlace,
} from "../../src/core/problem-report";
import { quoteShellArgument } from "../../src/core/shell-quoting";
import { renderEpoch } from "../../src/core/ledger-epoch-view";
import { epochOf } from "../../src/machine";
import { parseEvidenceLine } from "../../src/machine/evidence";
import { extractEvidence, isEngineTestRunCommand, isProblemReportCommand } from "../../src/machine/extract-evidence";
import type { Evidence } from "../../src/machine/types";
import { claudeCall } from "../fixtures/claude-tool-call";
import { agentIdOf, agentTypeOf } from "../fixtures/machine-identities";
import { refusal, value } from "../fixtures/parse-result";
import { BUG, CONTRACT_WRONG, problemReportArbitrary, receiptLine, reportingAttempt, SCOPE_NEED } from "../fixtures/problem-report";

const ATTEMPT = reportingAttempt();
const REPORTED = { taskId: ATTEMPT.taskId, attempt: ATTEMPT.authorityDigest, report: BUG };
const CLI = "/loom/engine/src/cli.ts";
const isEngineCli = (word: string): boolean => word === CLI;
const REPORT = `bun ${CLI} helper report-problem --task T1 --kind bug --file src/ledger.ts --statement 'debit is wrong'`;

describe("parseProblemReport", () => {
  it("admits each kind with exactly its own fields, and says where it points", () => {
    expect(problemReportPlace(BUG)).toBe("src/ledger.ts:12");
    expect(problemReportPlace(value(parseProblemReport({ ...BUG, line: null })))).toBe("src/ledger.ts");
    expect(problemReportPlace(SCOPE_NEED)).toBe("src/router.ts");
    expect(problemReportPlace(CONTRACT_WRONG)).toBe("tests/ledger.acceptance.test.ts \"AS-001: rejects\"");
    expect(problemReportPlace(value(parseProblemReport({ ...CONTRACT_WRONG, testcase: null })))).toBe("tests/ledger.acceptance.test.ts");
  });

  it.each<[string, unknown, string]>([
    ["no object", "bug", "must be an object"],
    ["an unknown kind", { ...BUG, kind: "opportunity" }, "kind must be one of bug, scope-need, contract-wrong"],
    ["a field of another kind", { ...SCOPE_NEED, line: 3 }, "a scope-need report has exactly kind, file, statement"],
    ["a missing field", { kind: "bug", file: "src/a.ts", statement: "x" }, "a bug report has exactly"],
    ["an absolute path", { ...BUG, file: "/etc/passwd" }, "file"],
    ["a path that leaves the repository", { ...BUG, file: "../other/a.ts" }, "file"],
    ["line zero", { ...BUG, line: 0 }, "line must be a positive integer"],
    ["a line that is text", { ...BUG, line: "12" }, "line must be a positive integer"],
    ["a blank statement", { ...BUG, statement: " " }, "statement must be non-empty text"],
    ["a statement of two lines", { ...BUG, statement: "one\ntwo" }, "statement must be a single line"],
    ["a statement that is too long", { ...BUG, statement: "x".repeat(MAX_PROBLEM_STATEMENT_LENGTH + 1) }, `at most ${MAX_PROBLEM_STATEMENT_LENGTH} characters, got ${MAX_PROBLEM_STATEMENT_LENGTH + 1}`],
    ["a blank testcase", { ...CONTRACT_WRONG, testcase: "" }, "testcase must be non-empty text"],
  ])("refuses %s, naming what to fix", (_label, raw, message) => {
    expect(refusal(parseProblemReport(raw))).toContain(message);
  });

  it("holds a statement of exactly the longest length", () => {
    expect(parseProblemReport({ ...BUG, statement: "x".repeat(MAX_PROBLEM_STATEMENT_LENGTH) }).ok).toBe(true);
  });
});

describe("parseProblemReportFlags", () => {
  const said = { file: "src/a.ts", statement: "x" };

  it("reads each kind's own flags, and null for one that was left out", () => {
    expect(value(parseProblemReportFlags({ kind: "bug", ...said, line: "7" }))).toEqual({ kind: "bug", ...said, line: 7 });
    expect(value(parseProblemReportFlags({ kind: "bug", ...said }))).toEqual({ kind: "bug", ...said, line: null });
    expect(value(parseProblemReportFlags({ kind: "scope-need", ...said }))).toEqual({ kind: "scope-need", ...said });
    expect(value(parseProblemReportFlags({ kind: "contract-wrong", ...said, testcase: "t" }))).toEqual({ kind: "contract-wrong", ...said, testcase: "t" });
    expect(value(parseProblemReportFlags({ kind: "contract-wrong", ...said }))).toEqual({ kind: "contract-wrong", ...said, testcase: null });
  });

  it("names an unknown kind before a flag that would belong to another", () => {
    expect(refusal(parseProblemReportFlags({ kind: "idea", ...said, line: "3" }))).toBe("kind must be one of bug, scope-need, contract-wrong");
  });

  it("refuses a flag of another kind, naming the kind that has it, and a line that is no number", () => {
    expect(refusal(parseProblemReportFlags({ kind: "scope-need", ...said, line: "3" }))).toBe("--line belongs to --kind bug; leave it out");
    expect(refusal(parseProblemReportFlags({ kind: "bug", ...said, testcase: "t" }))).toBe("--testcase belongs to --kind contract-wrong; leave it out");
    for (const line of ["7a", "", "-1", "0", "1.5", "1e3", " 7"]) {
      expect(refusal(parseProblemReportFlags({ kind: "bug", ...said, line }))).toBe("line must be a positive integer");
    }
  });
});

describe("the receipt", () => {
  it("round-trips every report, whatever was printed before it", () => {
    fc.assert(fc.property(problemReportArbitrary, fc.string(), (report, noise) => {
      expect(parseProblemReportReceipt(`${noise}\n${receiptLine(ATTEMPT, report)}\n\n`)).toEqual({ ok: true, value: { ...REPORTED, report } });
    }));
  });

  it("is read only from the last non-empty line, and only when exact", () => {
    const line = receiptLine(ATTEMPT, BUG);
    const body = JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>;
    const wire = (patch: Record<string, unknown>): string => `${line.slice(0, line.indexOf("{"))}${JSON.stringify({ ...body, ...patch })}`;
    expect(parseProblemReportReceipt(wire({})).ok).toBe(true);
    expect(refusal(parseProblemReportReceipt(`${line}\nmore output`))).toContain("last output line is not a problem-report receipt");
    expect(refusal(parseProblemReportReceipt(""))).toContain("last output line");
    expect(refusal(parseProblemReportReceipt(line.slice(0, -1)))).toContain("not JSON");
    for (const patch of [{ extra: 1 }, { schemaVersion: 2 }, { kind: "other" }, { taskId: "one" }, { attempt: "abc" }, { report: { ...BUG, line: -1 } }]) {
      expect(parseProblemReportReceipt(wire(patch)).ok, JSON.stringify(patch)).toBe(false);
    }
  });

  it("carries what a ledger line carries, and nothing else is a reported problem", () => {
    expect(parseReportedProblem(JSON.parse(JSON.stringify(REPORTED)))).toEqual({ ok: true, value: REPORTED });
    expect(parseReportedProblem({ ...REPORTED, wave: 1 }).ok).toBe(false);
    expect(parseReportedProblem(null).ok).toBe(false);
  });
});

/** The ProblemReport facts one Bash call minted. */
const minted = (command: string, response: Readonly<Record<string, unknown>>, engineCli = isEngineCli): readonly Evidence[] =>
  extractEvidence(claudeCall("Bash", { command }, response), () => null, engineCli).events.filter(({ kind }) => kind === "ProblemReport");
const printed = { exit_code: 0, stdout: `report-problem: T1 reports a bug\n${receiptLine(ATTEMPT, BUG)}\n` };

describe("the recorder mints a ProblemReport from the helper's receipt", () => {
  it("mints one fact from the bare command", () => {
    expect(minted(REPORT, printed)).toEqual([{ kind: "ProblemReport", reported: REPORTED }]);
  });

  it.each([
    ["chained before", `cd /repo && ${REPORT}`],
    ["chained after", `${REPORT} ; echo done`],
    ["piped", `${REPORT} | tail -1`],
    ["redirected", `${REPORT} > out.txt`],
    ["behind an environment prefix", `LOOM_STATE_PATH=/other ${REPORT}`],
    ["with a substitution", `bun ${CLI} helper report-problem --statement "$(cat x)"`],
    ["another helper", `bun ${CLI} helper run-tests --files a.test.ts`],
    ["an echo of a receipt", "echo LOOM_PROBLEM_REPORT_RECEIPT"],
  ])("mints nothing from a command %s", (_label, command) => {
    expect(minted(command, printed)).toEqual([]);
    expect(isProblemReportCommand(command, isEngineCli)).toBe(false);
  });

  it("mints nothing from an interrupted call, output without a receipt, or a CLI that is not this engine's", () => {
    expect(minted(REPORT, { ...printed, interrupted: true })).toEqual([]);
    expect(minted(REPORT, { exit_code: 1, stdout: "", stderr: "report-problem: nothing was reported" })).toEqual([]);
    expect(minted(REPORT, printed, () => false)).toEqual([]);
  });

  describe.each([
    ["report-problem", REPORT, isProblemReportCommand],
    ["run-tests", `bun ${CLI} helper run-tests --files 'a.test.ts'`, isEngineTestRunCommand],
  ] as const)("the bare form of %s accounts for every character", (_helper, bare, isBare) => {
    it.each([
      ["a comment that hides a second line's quote", `${bare} #'\nrm -rf src #'`],
      ["a comment", `${bare} # done`],
      ["an ANSI-C string that hides a separator", `${bare} --note $'\\'' ; rm -rf src #'`],
      ["an ANSI-C string", `${bare} --note $'x'`],
      ["a translated string", `${bare} --note $"x"`],
      ["a second line", `${bare}\nrm -rf src`],
      ["a line before it that sets the environment", `FOO=1\n${bare}`],
      ["an expansion that nests quotes", `${bare} --note "\${X:-'}" ; rm -rf src "'"`],
      ["a command substitution", `${bare} --note $(rm -rf src)`],
      ["a backtick in double quotes", `${bare} --note "\`rm -rf src\`"`],
      ["a process substitution", `${bare} --note <(rm -rf src)`],
      ["a substitution split by a continued line", `${bare} --note $\\\n(rm -rf src)`],
      ["the same in double quotes", `${bare} --note "$\\\n(rm -rf src)"`],
      ["an ANSI-C string split by a continued line", `${bare} --note $\\\n'\\'' ; rm -rf src #'`],
      ["a group", `(${bare})`],
      ["a trailing ampersand", `${bare} &`],
      ["a trailing semicolon", `${bare};`],
      ["an unclosed quote", `${bare} --note 'x`],
    ])("refuses %s", (_label, command) => {
      expect(isBare(command, isEngineCli)).toBe(false);
    });

    it.each([
      ["itself", bare],
      ["a trailing newline", `${bare}\n`],
      ["a newline inside single quotes", `${bare} --note 'one\ntwo # not a comment'`],
      ["an apostrophe between single-quoted spans", `${bare} --note 'it'\\''s; done'`],
      ["shell characters inside single quotes", `${bare} --note 'a > b; \`c\` $(d) $'`],
      ["a hash inside a word", `${bare} --note issue#12`],
      ["a plain variable read", `${bare} --note "$HOME"`],
    ])("accepts %s", (_label, command) => {
      expect(isBare(command, isEngineCli)).toBe(true);
    });

    it("refuses anything appended to it that a shell reads as more than words", () => {
      const more = fc.constantFrom(" ; x", " && x", " | x", " > x", " # x", "\nx", " `x`", " $(x)", " $'x'", " &", " <x", " (x)");
      fc.assert(fc.property(more, fc.constantFrom("", " 'q'", " #'", " \""), (added, tail) => {
        expect(isBare(`${bare}${added}${tail}`, isEngineCli)).toBe(false);
      }));
    });
  });

  it("accepts no line in which real bash runs a second command", () => {
    const piece = fc.constantFrom("$", "\\", "\\\n", "'", '"', "`", " ", "#", "x", "{", "}", "(second)", ";second #", "\nsecond\n");
    const line = fc.tuple(fc.constantFrom("", '"', "'"), fc.array(piece, { minLength: 1, maxLength: 8 }))
      .map(([quote, pieces]) => `bun ${CLI} helper report-problem ${quote}${pieces.join("")}${quote}`);
    const accepted = fc.sample(line, 20_000).filter((command) => isProblemReportCommand(command, isEngineCli));
    expect(accepted.length).toBeGreaterThan(1_000);
    // The arguments go first: macOS's bash 3.2 copies all of them at each call of a function.
    const script = 'bun() { :; }; second() { echo "RAN: $line" >&3; }; lines=("$@"); set --; for line in "${lines[@]}"; do eval "$line"; done 3>&1 >/dev/null 2>&1';
    expect(execFileSync("bash", ["-c", script, "bash", ...accepted], { encoding: "utf8" })).toBe("");
  });

  it("recognizes the command whatever its quoted statement holds", () => {
    fc.assert(fc.property(problemReportArbitrary, ({ kind, file, statement }) => {
      const command = `bun ${CLI} helper report-problem --task T1 --kind ${kind} --file ${quoteShellArgument(file)} --statement ${quoteShellArgument(statement)}`;
      expect(isProblemReportCommand(command, isEngineCli), command).toBe(true);
    }));
  });
});

describe("the ledger fact", () => {
  const epoch = epochOf(agentIdOf("agent-1"), agentTypeOf("code-implementer-agent"));
  const line = (event: unknown): string => JSON.stringify({ epoch, event });

  it("round-trips through a ledger line, and renders as one fact", () => {
    fc.assert(fc.property(problemReportArbitrary, (report) => {
      const event = { kind: "ProblemReport", reported: { ...REPORTED, report } };
      expect(value(parseEvidenceLine(line(event))).event).toEqual(event);
    }));
    const record = value(parseEvidenceLine(line({ kind: "ProblemReport", reported: REPORTED })));
    expect(renderEpoch([record], epoch).join("\n")).toContain("debit accepts a negative amount");
  });

  it("is refused when its content is not one the parser mints", () => {
    expect(parseEvidenceLine(line({ kind: "ProblemReport", reported: { ...REPORTED, report: { ...BUG, line: 0 } } })).ok).toBe(false);
    expect(parseEvidenceLine(line({ kind: "ProblemReport" })).ok).toBe(false);
  });
});
