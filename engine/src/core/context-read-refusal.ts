/**
 * Why a Context Packet read was refused, by what the agent that ran the
 * command can do about it (ADR-0186). An agent types the reader command anew
 * for every page, so most refusals are its own typing mistakes: it must be
 * told so, or it reports a readable packet as unavailable and stops.
 *
 * Every refusal grants nothing. Pure: `orchestration/context-reader-command` reads and prints.
 */
import { boundDiagnosticMessage, parseContextDigest, type ContextDigest, type DomainResult } from "./orchestration-contract";

/**
 * Where the fault of a refused read lies: in the `command` copied from the
 * task, in the `selection` the agent appended to it, or in the `packet` itself.
 */
export type ContextReadFault = "command" | "selection" | "packet";
export type ContextReadRefusal = Readonly<{ fault: ContextReadFault; message: string }>;

/** What a packet read gives: the value, or whose fault its refusal is. */
export type ContextRead<T> = DomainResult<T, ContextReadRefusal>;

export const refuseRead = (fault: ContextReadFault, message: string): Readonly<{ ok: false; error: ContextReadRefusal }> =>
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

/** The packet file a command names, the digest that packet must prove, and where the command says it. */
export type NamedPacket = Readonly<{ path: string; digest: string; digestFrom: "file-name" | "flag" }>;

/**
 * The packet a command names. A Run Directory stores a packet under its own
 * digest, so the path alone says which packet is expected; a command issued
 * before ADR-0186 also spells the digest out, and that spelling then decides.
 */
export function namedPacket(path: string | undefined, digest: string | undefined): ContextRead<NamedPacket> {
  if (path === undefined) return refuseRead("command", "--packet has no value");
  if (!path.startsWith("/")) return refuseRead("command", `--packet must be an absolute path, not "${path}"`);
  if (digest !== undefined) return { ok: true, value: Object.freeze({ path, digest, digestFrom: "flag" }) };
  const leaf = path.slice(path.lastIndexOf("/") + 1);
  const named = packetFileDigest(leaf);
  return named === null
    ? refuseRead("command", `--packet must end in the packet's 64-character digest and ".json", not "${leaf}" (${leaf.length} characters)`)
    : { ok: true, value: Object.freeze({ path, digest: named, digestFrom: "file-name" }) };
}

/**
 * The refusal of a sound packet with another digest than the command names, or
 * null. A file that holds another packet than its own name says is damage in
 * the Run Directory; no copy of the command repairs that.
 */
export function digestMismatch(packetDigest: string, { digest, digestFrom }: NamedPacket): ContextReadRefusal | null {
  if (packetDigest === digest) return null;
  return (digestFrom === "file-name"
    ? refuseRead("packet", "the file holds another packet than the one its name says")
    : refuseRead("command", "the packet at --packet does not have the digest that --digest names")).error;
}

function packetFileDigest(leaf: string): ContextDigest | null {
  if (!leaf.endsWith(".json")) return null;
  const digest = parseContextDigest(leaf.slice(0, -".json".length));
  return digest.ok ? digest.value : null;
}

/** The refusal of a packet path whose first missing part is named, or null when the whole path exists. */
export function missingPacketPath(path: string, exists: (path: string) => boolean): ContextReadRefusal | null {
  const parts = path.split("/").slice(1);
  const missing = parts.findIndex((_, index) => !exists(`/${parts.slice(0, index + 1).join("/")}`));
  return missing < 0 ? null
    : refuseRead("command", `--packet names nothing: there is no "${parts[missing]}" in /${parts.slice(0, missing).join("/")}`).error;
}
