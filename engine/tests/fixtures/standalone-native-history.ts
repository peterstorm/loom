import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ByteSection, ContextPacket } from "../../src/core/context-packets";
import type { RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { canonicalTempDir } from "./canonical-temp-dir";
import { git } from "./git-repository";
import { value } from "./parse-result";

/** A repository the native legacy fixture can freeze: the explicit scope's three
 *  files, committed. Run a preparation with this repository as the process cwd —
 *  it reads HEAD from the ambient repository. */
export function nativeLegacyRepository(suffix: string): string {
  const root = canonicalTempDir(`loom-native-legacy-${suffix}-`);
  for (const [path, text] of [
    ["src/repair.mjs", "export const repair = 1;\n"],
    ["src/types.ts", "export type Fixture = string;\n"],
    ["README.md", "# Fixture\n"],
  ] as const) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture legacy scope"]);
  return root;
}

/** `startNativeLegacyReview` with `repository` (a `nativeLegacyRepository`) as
 *  the process cwd for exactly the issuance, restored however it ends. */
export async function startNativeLegacyReviewIn(repository: string, handle: RunDirHandle) {
  const previousCwd = process.cwd();
  try {
    process.chdir(repository);
    return await startNativeLegacyReview(handle);
  } finally {
    process.chdir(previousCwd);
  }
}

/** Genuine owned legacy issuance, never a relocated history pack or downgraded current Run.
 *  Each reviewer is issued under its catalog profile, so the archived v1
 *  contract carries the same local Pi binding a current request does.
 *
 *  `extraFixedContext` appends sections to every reviewer packet, so a caller
 *  can distinguish contexts WITHIN the genuine issuance (a transport fixture
 *  that needs two runs whose packets differ) instead of hand-building a packet
 *  the roster would refuse. */
export async function startNativeLegacyReview(handle: RunDirHandle, extraFixedContext: readonly ByteSection[] = []) {
  const scopePolicy = await import("../../src/core/standalone-review-scope");
  const preparation = await import("../../src/core/standalone-review-preparation");
  const packets = await import("../../src/core/context-packets");
  const models = await import("../../src/core/model-profiles");
  const changedPaths = await import("../../src/handlers/helpers/programs/changed-paths");
  const standaloneRequests = await import("../../src/handlers/helpers/programs/standalone-requests");
  const publication = await import("../../src/handlers/helpers/programs/request-publication");
  const history = await import("./standalone-reviewer-protocol");
  const machine = await import("../../src/core/standalone-review");
  const checkpoint = await import("../../src/core/standalone-review-checkpoint");
  const scope = ["src/repair.mjs", "src/types.ts", "README.md"];
  const head = changedPaths.gitText(["rev-parse", "HEAD"], "refuse");
  const source = standaloneRequests.frozenScopeSection(scope, head);
  const contexts: ContextPacket[] = [];
  const roster = scopePolicy.STANDALONE_REVIEWER_ROLES.map(role => {
    const policy = value(models.resolveAgentPolicy(role));
    const profile = value(models.resolveModelProfile(policy.profile));
    return { slotId: `slot:${role}`, attempts: ([1, 2] as const).map(attempt => {
      const identity = { runId: handle.runId, requestId: standaloneRequests.standaloneRequestId(handle.runId, role, attempt),
        role, attempt, requiredSkill: policy.requiredSkill };
      const legacy = history.legacyStandaloneContext(identity, scope);
      const packet = value(packets.buildContextPacket({ ...legacy, fixedContext: [...legacy.fixedContext, source, ...extraFixedContext] }));
      contexts.push(packet);
      return { ...identity, slotId: `slot:${role}`, program: "standalone-review", modelProfile: profile.id,
        harnessBinding: { pi: models.lowerModelProfile(profile, "pi"), claude: models.lowerModelProfile(profile, "claude-code") },
        contextDigest: packet.digest, outputSlot: `transcripts/slot:${role}/attempt-${attempt}.raw` };
    }) };
  });
  const prepared = value(preparation.prepareStandaloneReview({ runId: handle.runId, explicitScope: scope,
    changedPaths: { unstaged: scope, staged: [], committed: [], base_revision: null, head_revision: head },
    reviewMetadata: { requested_kinds: ["all"], docs_only: false, source_or_test_changed: true, types_changed: true,
      comments_changed: true, additions: 1, file_count: scope.length, new_structure: false, languages: ["TypeScript"] },
    scopeSafety: scope.map(path => ({ path, status: "safe" })), roster }));
  const registration = history.standaloneFixtureRegistration(prepared.authority);
  value(await handle.registerProgram(registration));
  const batch = await publication.publishLegacyInitialBatch(handle, prepared.initialRequests.map(authority => ({ authority,
    context: { digest: authority.contextDigest, slot: `contexts/${authority.contextDigest}.json` } })), contexts, "standalone-review");
  if (!batch.ok) throw Error(batch.message);
  const awaiting = value(machine.reduceStandaloneReviewMachine(machine.startStandaloneReviewMachine(prepared.authority), { kind: "review-batch-published", runId: handle.runId }));
  await handle.writeCheckpoint(checkpoint.serializeStandaloneReviewMachineState(awaiting));
  return { ok: true as const, action: batch.action };
}
