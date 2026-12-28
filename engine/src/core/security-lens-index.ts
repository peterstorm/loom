/**
 * The lens index: every attack class the vendored lens documents define, and
 * the one spelling a coverage unit may name each by (ADR-0203).
 *
 * A class is a heading a hunter is assigned: a bold entry of
 * `ATTACK-CLASSES.md`, or a class section of a companion lens. Its name is the
 * heading without the `subagent_type` note, lowercased, every other run of
 * characters a hyphen. A BLOCK is `<lens>#<class>`. The slugs are unique across
 * the lenses, so one class has one name and one cell.
 *
 * The table is written out rather than read from disk, so the core stays pure
 * and the classes are literal types;
 * `engine/tests/security/security-lens-index.test.ts` holds it equal to the
 * vendored documents.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { z } from "zod/v4";
import { wireForm } from "./answer-shape";
import { coverageRefsSchema, isOneOf, type CoverageRefs } from "./security-audit-contract";
import { SECURITY_LENSES, type SecurityLens } from "./security-lenses";

/** Each lens's classes, in the document's order. */
export const LENS_CLASSES = {
  "ATTACK-CLASSES.md": [
    "injection",
    "access-control",
    "resource-and-file-handling",
    "cryptography-and-secrets",
    "business-logic",
    "feature-abuse-and-data-leakage",
    "chained-vulnerabilities-and-trust-boundaries",
    "wildcard",
    "obvious-things",
  ],
  "WEB-PROTOCOL-AND-AUTH.md": [
    "http-framing-and-cache-attack-classes",
    "browser-session-attack-classes",
    "federated-identity-attack-classes",
    "mfa-passkey-and-account-transition-attack-classes",
    "api-key-and-mtls-attack-classes",
  ],
  "CLIENT-SIDE.md": [
    "dom-and-object-state-attack-classes",
    "cross-origin-messaging-and-network-attack-classes",
    "service-worker-and-browser-storage-attack-classes",
    "cross-site-information-leak-classes",
    "ui-redress-and-navigation-attack-classes",
  ],
  "AI-AND-LLM.md": [
    "context-retrieval-and-memory-attack-classes",
    "tool-and-action-attack-classes",
    "mcp-and-sub-agent-trust-classes",
    "output-and-disclosure-attack-classes",
  ],
  "MEMORY-SAFETY-AND-BINARY.md": [
    "bounds-integer-and-representation-attack-classes",
    "lifetime-type-and-concurrency-attack-classes",
    "ffi-and-abi-attack-classes",
    "binary-loading-and-runtime-attack-classes",
    "kernel-and-privileged-interface-attack-classes",
  ],
  "SUPPLY-CHAIN-AND-RELEASE.md": [
    "dependency-and-build-input-attack-classes",
    "ci-and-automation-attack-classes",
    "release-and-update-attack-classes",
  ],
  "CLOUD-AND-DEPLOYMENT.md": [
    "workload-identity-and-iam-attack-classes",
    "ingress-network-and-control-plane-attack-classes",
    "container-and-orchestration-attack-classes",
    "configuration-and-secret-lifecycle-attack-classes",
    "managed-storage-events-and-edge-attack-classes",
  ],
  "PROTOCOLS-RPC-AND-MESSAGING.md": [
    "framing-schema-and-interpretation-attack-classes",
    "rpc-identity-and-authorization-attack-classes",
    "broker-and-queue-isolation-attack-classes",
    "replay-ordering-and-transaction-attack-classes",
  ],
  "RESOURCE-EXHAUSTION-AND-AVAILABILITY.md": [
    "computational-amplification-attack-classes",
    "resource-accumulation-attack-classes",
    "quota-and-scheduling-attack-classes",
    "failure-and-recovery-attack-classes",
  ],
  "DATA-ISOLATION-AND-LIFECYCLE.md": [
    "tenant-and-object-isolation-attack-classes",
    "derived-data-and-disclosure-attack-classes",
    "export-backup-restore-and-migration-attack-classes",
    "deletion-revocation-and-lifecycle-attack-classes",
  ],
  "DESKTOP-MOBILE-AND-LOCAL-IPC.md": [
    "deep-link-callback-and-navigation-attack-classes",
    "webview-and-native-bridge-attack-classes",
    "local-ipc-and-exported-component-attack-classes",
    "privileged-helper-and-local-file-attack-classes",
    "application-state-and-device-lifecycle-attack-classes",
  ],
} as const satisfies Readonly<Record<SecurityLens, readonly string[]>>;

type ClassOf<Lens extends SecurityLens> = (typeof LENS_CLASSES)[Lens][number];

/** An attack class some vendored lens defines. */
export type AttackClass = ClassOf<SecurityLens>;
export const ATTACK_CLASSES: readonly AttackClass[] = SECURITY_LENSES.flatMap((lens) => LENS_CLASSES[lens]);

// --- Blocks ---

const BASE_LENS = "ATTACK-CLASSES.md";
type CompanionLens = Exclude<SecurityLens, typeof BASE_LENS>;
const COMPANION_LENSES: readonly CompanionLens[] = SECURITY_LENSES.filter((lens) => lens !== BASE_LENS);

/** `<lens>#<class>`, the class one that lens defines. */
type BlockOf<Lens extends SecurityLens> = { [L in Lens]: `${L}#${ClassOf<L>}` }[Lens];
export type LensBlock = BlockOf<SecurityLens>;

const isBlockOf = <Lens extends SecurityLens>(lenses: readonly Lens[], value: unknown): value is BlockOf<Lens> =>
  lenses.some((lens) => LENS_CLASSES[lens].some((attackClass) => value === `${lens}#${attackClass}`));

/** What to write instead of `value`: a section of the lens it names, or a lens
 *  the field takes. */
function blockRefusal(lenses: readonly SecurityLens[], value: unknown): string {
  const named = lenses.find((lens) => typeof value === "string" && value.startsWith(`${lens}#`));
  return named === undefined
    ? `${JSON.stringify(value)} names no block; write <lens>#<class-section>, the lens one of ${lenses.join(", ")}`
    : `${named} has no class section ${JSON.stringify(String(value).slice(named.length + 1))}; ` +
      `write ${named}# and one of ${LENS_CLASSES[named].join(", ")}`;
}

const blockSchema = <Lens extends SecurityLens>(lenses: readonly Lens[]) =>
  wireForm("string", z.custom<BlockOf<Lens>>((value) => isBlockOf(lenses, value), {
    error: ({ input }) => (input === undefined ? "required" : blockRefusal(lenses, input)),
  }));

/** A class of the base list: a unit's `ordinary_attack_class_block`. */
export const baseBlockSchema = blockSchema([BASE_LENS]);
/** A class section of a companion lens: one of a unit's `selected_companion_blocks`. */
export const companionBlockSchema = blockSchema(COMPANION_LENSES);
/** Any class: what an exclusion may name. */
export const lensBlockSchema = blockSchema(SECURITY_LENSES);

// --- A unit's attack class ---

/** Coverage refs whose attack class a vendored lens defines: what a NEW unit is
 *  seeded from. A stored ledger may hold older refs, so `CoverageRefs` itself
 *  keeps the class a string. */
export type ClassifiedRefs = CoverageRefs & Readonly<{ attack_class: AttackClass }>;

const isClassified = (refs: CoverageRefs): refs is ClassifiedRefs => isOneOf(ATTACK_CLASSES, refs.attack_class);

export const classifiedRefsSchema = coverageRefsSchema.transform((refs, ctx): ClassifiedRefs => {
  if (isClassified(refs)) return refs;
  ctx.addIssue({
    code: "custom",
    path: ["attack_class"],
    message: `no vendored lens defines the attack class ${JSON.stringify(refs.attack_class)}; write one of ` +
      `${LENS_CLASSES[BASE_LENS].join(", ")}, or the class section of a companion lens (the part of its block after #)`,
  });
  return z.NEVER;
});
