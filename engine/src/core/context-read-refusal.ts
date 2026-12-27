/**
 * Why a Context Packet read was refused, by what the agent that ran the
 * command can do about it (ADR-0187). An agent types the reader command anew
 * for every page, so most refusals are its own typing mistakes: it must be
 * told so, or it reports a readable packet as unavailable and stops.
 *
 * Every refusal grants nothing. Pure: `orchestration/context-reader-command` reads and prints.
 */
import { boundDiagnosticMessage, parseContextDigest, type ContextDigest, type DomainResult } from "./orchestration-contract";

/** The two parts of a typed reader command: the `command` copied from the task, and the `selection` the agent appended to it. */
export type CommandPart = "command" | "selection";
/** Where the fault of a refused read lies: in a part of the command, or in the `packet` itself. */
export type ContextReadFault = CommandPart | "packet";
export type ContextReadRefusal = Readonly<{ fault: ContextReadFault; message: string }>;

/** What a packet read gives: the value, or whose fault its refusal is. */
export type ContextRead<T> = DomainResult<T, ContextReadRefusal>;

type RefusedRead = Extract<ContextRead<never>, { ok: false }>;

export const refuseRead = (fault: ContextReadFault, message: string): RefusedRead =>
  Object.freeze({ ok: false, error: Object.freeze({ fault, message }) });

const ADVICE: Readonly<Record<ContextReadFault, string>> = Object.freeze({
  command: "The command was not copied exactly: copy it whole from your task again, then append your selection.",
  selection: "Correct what you appended to the command, and run it again.",
  packet: "The command was understood, so copying it again does not help: report the context as unavailable and stop.",
});

/**
 * The one line a refused read prints. A message may quote an argument or the
 * packet, so it is bounded, and no control character or line break of it
 * survives: read coverage reads tool output line by line (ADR-0022).
 */
export function contextReadRefusalLine(subject: string, { fault, message }: ContextReadRefusal): string {
  const oneLine = boundDiagnosticMessage(message.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " "));
  return `${subject} failed (${fault}): ${oneLine}. ${ADVICE[fault]} No authority granted.\n`;
}

/** The digest a packet must prove, and what says so: the name of its file, or the `--digest` of a command issued before ADR-0187. */
export type ExpectedDigest =
  | Readonly<{ from: "file-name"; digest: ContextDigest }>
  | Readonly<{ from: "flag"; digest: string }>;

/** The packet file a command names, and the digest that packet must prove. */
export type NamedPacket = Readonly<{ path: string; expected: ExpectedDigest }>;
const named = (path: string, expected: ExpectedDigest): ContextRead<NamedPacket> =>
  ({ ok: true, value: Object.freeze({ path, expected: Object.freeze(expected) }) });

/**
 * The packet a command names. A Run Directory stores a packet under its own
 * digest, so the path alone says which packet is expected; a command issued
 * before ADR-0187 also spells the digest out, and that spelling then decides.
 */
export function namedPacket(path: string | undefined, digest: string | undefined): ContextRead<NamedPacket> {
  if (path === undefined) return refuseRead("command", "--packet has no value");
  if (!path.startsWith("/")) return refuseRead("command", `--packet must be an absolute path, not "${path}"`);
  if (digest !== undefined) return named(path, { from: "flag", digest });
  const leaf = path.slice(path.lastIndexOf("/") + 1);
  const fileDigest = packetFileDigest(leaf);
  return fileDigest === null
    ? refuseRead("command", `--packet must end in the packet's 64-character digest and ".json", not "${leaf}" (${leaf.length} characters)`)
    : named(path, { from: "file-name", digest: fileDigest });
}

/**
 * The refusal of a sound packet with another digest than the command names, or
 * null. A file that holds another packet than its own name says is damage in
 * the Run Directory; no copy of the command repairs that.
 */
export function digestMismatch(packetDigest: string, { from, digest }: ExpectedDigest): RefusedRead | null {
  if (packetDigest === digest) return null;
  return from === "file-name"
    ? refuseRead("packet", "the file holds another packet than the one its name says")
    : refuseRead("command", "the packet at --packet does not have the digest that --digest names");
}

function packetFileDigest(leaf: string): ContextDigest | null {
  if (!leaf.endsWith(".json")) return null;
  const digest = parseContextDigest(leaf.slice(0, -".json".length));
  return digest.ok ? digest.value : null;
}

/** The refusal of a packet path whose first missing part is named, or null when the whole path exists. */
export function missingPacketPath(path: string, exists: (path: string) => boolean): RefusedRead | null {
  const parts = path.split("/").slice(1);
  const missing = parts.findIndex((_, index) => !exists(`/${parts.slice(0, index + 1).join("/")}`));
  return missing < 0 ? null
    : refuseRead("command", `--packet names nothing: there is no "${parts[missing]}" in /${parts.slice(0, missing).join("/")}`);
}
