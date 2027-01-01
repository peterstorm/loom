/**
 * What a CLI program that runs as a Pi child has to say, and hear, in words of
 * its own (functional core: no I/O). ADR-0184, ADR-0186.
 *
 * Loom's Pi extension judges such a child, so each program's hook payloads and
 * stream are read into the words of Pi's extension events, and the extension's
 * answers are written in the program's. A `ChildDialect` is that translation and
 * nothing else: which calls count is decided in `core/cli-child-record.ts`.
 */

import { match } from "ts-pattern";
import type { BashToolOutcome } from "../machine/harness-tool-call-types";
import { WORK_ALLOWS, type CliBackend, type JudgedWork } from "./cli-backend";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import type { UnknownRecord } from "./plain-record";

export type PiChildCall = Readonly<{ type: "tool_call"; toolName: string; toolCallId: string; input: UnknownRecord }>;
export type PiChildResult = Readonly<{
  type: "tool_result";
  toolName: string;
  toolCallId: string;
  input: UnknownRecord;
  content: readonly Readonly<{ type: "text"; text: string }>[];
  isError: boolean;
  details: Readonly<{ exitCode: number }> | undefined;
}>;

/** What the hook program does for the program that ran it: the text it prints, and its exit code. */
export type HookAnswer = Readonly<{ exit: 0 | 2; stdout: string; stderr: string }>;
export const SILENT_HOOK: HookAnswer = Object.freeze({ exit: 0, stdout: "", stderr: "" });

/** What the program says a call came to, as one value to compare: it says so twice, to the hook and in its stream. */
export const toldEnd = (failed: boolean, said: unknown): string => JSON.stringify([failed, said]);

/**
 * A finished call as the hook reported it. `answer` says what the extension made
 * of it, and `told` what the stream has to say of the call then.
 */
export type EndedCall = Readonly<{
  result: PiChildResult;
  answer: (judged: PiChildResult) => Readonly<{ answer: HookAnswer; told: string }>;
}>;

/** A tool of Pi and what it is called with, before a call of it has an id. */
export type PiChildAct = Pick<PiChildCall, "toolName" | "input">;

/**
 * A call of Pi's `toolName` on one file. Refused is a path for which the program
 * could open another file than the one Loom reads in the text: one that goes up,
 * after a link, and one with a space around it, which a program may cut off.
 */
export function onFile(toolName: string, path: string, rest: UnknownRecord): DomainResult<PiChildAct, string> {
  if (path.split("/").includes("..")) return failure(`${path} goes up with "..": name the file by its plain path`);
  if (path !== path.trim()) return failure(`${JSON.stringify(path)} begins or ends with a space: name the file by its plain path`);
  return success(Object.freeze({ toolName, input: Object.freeze({ path, ...rest }) }));
}

/**
 * The program asks whether it may do what one of its own rules holds back. It
 * names no call, so `act` has to tell which one it means.
 */
export type AskedPermission = Readonly<{ act: PiChildAct; answer: (granted: boolean) => HookAnswer }>;

/** One hook payload: a call that is about to run, a permission asked for it, one that has ended, or none of them. */
export type HookReport =
  | Readonly<{ kind: "before"; call: DomainResult<PiChildCall, string> }>
  | Readonly<{ kind: "permission"; asked: DomainResult<AskedPermission, string> }>
  | Readonly<{ kind: "after"; ended: DomainResult<EndedCall, string> }>
  | Readonly<{ kind: "unknown"; reason: string }>;

// ─── The stream ───────────────────────────────────────────────────────────

/** `tool` and `input` are the program's own. */
export type Said = Readonly<{ kind: "text"; text: string }> | Readonly<{ kind: "call"; id: string; tool: string; input: UnknownRecord }>;
/** `text` is what the model reads, a long output cut short, and a command's in Pi's words where the program frames it in its own; `told` is what the hook must have been told; `ran` is whether the call ran, going by this alone. */
export type Returned = Readonly<{ id: string; text: string; told: string; ran: boolean }>;

/** A piece of the conversation, as the stream shows it. */
export type ChildTurn =
  | Readonly<{ kind: "assistant"; said: readonly Said[] }>
  | Readonly<{ kind: "returned"; results: readonly Returned[] }>;

/** Pi's tool that asks the user, which is also what a question of a CLI program is judged as. */
export const QUESTION_TOOL = "AskUserQuestion";
/** Its name on the server a CLI program gets it from. `agy` leaves out a tool whose whole name is longer than 64 characters, and puts 51 before it. */
export const CLI_QUESTION_TOOL = "ask_user";

const isWriting = ({ toolName }: PiChildAct): boolean => toolName === "edit" || toolName === "write";

/** Why a call is none of `work`, or null when it is. The program was given no tool for it, and may make it all the same. */
export function outsideWork(call: PiChildCall, work: JudgedWork): string | null {
  const { writes, commands, asks } = WORK_ALLOWS[work];
  if (isWriting(call) && !writes) return "this Agent only reads";
  if (call.toolName === QUESTION_TOOL && !asks) return "this Agent asks the user nothing";
  return call.toolName === "bash" && !commands ? "this Agent runs no commands" : null;
}

// ─── The end of the run ───────────────────────────────────────────────────

/** Whether a program that is about to end may. */
export type EndVerdict = Readonly<{ kind: "let-go" }> | Readonly<{ kind: "hold"; message: string }>;
export const LET_GO: EndVerdict = Object.freeze({ kind: "let-go" });

/**
 * How a program asks before it ends, and is kept working. It is no `HookReport`,
 * because its doubts go the other way: a call without a clear answer is refused, and an end
 * without one is let go, with `SILENT_HOOK`. So only `hold` keeps a program from its end.
 */
export type ChildEnds = Readonly<{
  /** Whether `payload` asks for the end of the run. */
  isEnd: (payload: unknown) => boolean;
  /** Keeps the program working, with `message` in front of it. */
  hold: (message: string) => HookAnswer;
}>;

export type ChildDialect = Readonly<{
  program: CliBackend;
  read: (payload: unknown) => HookReport;
  /** Lets a call run. */
  allow: HookAnswer;
  /** Keeps a call from running. */
  refuse: (reason: string) => HookAnswer;
  /** Tells the model that the report of a finished call was not accepted. */
  reject: (reason: string) => HookAnswer;
  /** Null for a program that has nothing to ask with before it ends. */
  ends: ChildEnds | null;
  /** The conversation in all the program printed. */
  turns: (stdout: string) => readonly ChildTurn[];
}>;

// ─── A command's end, as Pi says it ───────────────────────────────────────

const withStatus = (text: string, status: string): string => text === "" ? status : `${text}\n\n${status}`;

/**
 * How a command ended, as Pi's Bash tool says it. Pi reads a result without an error as exit 0, so an unknown exit is an error here.
 * `errors` stands before the output: a helper's receipt is read from the last line, and the helper writes it to its output.
 */
export const bashSaid = (outcome: BashToolOutcome, program: string, errors = ""): Pick<PiChildResult, "isError" | "details"> & Readonly<{ text: string }> =>
  match(outcome)
    .with({ kind: "exited" }, ({ exit, stdout }) => {
      const text = [errors, stdout].filter((part) => part !== "").join("\n");
      return { text: exit === 0 ? text : withStatus(text, `Command exited with code ${exit}`), isError: exit !== 0, details: { exitCode: exit } };
    })
    // Pi has no background: only its word for a killed command says that this one never ended, so that no exit is read.
    .with({ kind: "interrupted" }, { kind: "backgrounded" }, () => ({ text: "Command aborted", isError: true, details: undefined }))
    .with({ kind: "exit-unknown" }, ({ stdout }) => ({ text: withStatus(stdout, `${program} did not say how this command ended`), isError: true, details: undefined }))
    .exhaustive();

/** What the extension added to a call's result, for a program that shows its model its own. */
export function addedTo(own: PiChildResult, judged: PiChildResult): string {
  const known = new Set(own.content.map(({ text }) => text));
  return judged.content.flatMap(({ text }) => known.has(text) ? [] : [text]).join("\n\n");
}
