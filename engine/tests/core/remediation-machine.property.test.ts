import { createHash } from "node:crypto";
import { ENGINE_EVIDENCE_POLICY } from "../../src/core/engine-owned-paths";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  auditRemediationPaths,
  compareExactPathSets,
  createStandaloneResultPublicationAuthorityResolver,
  freezePathAuthority,
  inspectVerifiedIndexInstallation,
  parseAuditedPathSet as parseAuditedPathSetWithAuthority,
  parseCanonicalRepositoryRelativePath,
  parseDirtyPathObservation,
  parseFixedGitPathspecContract,
  parseRemediationPathAuthority as parseRemediationPathAuthorityWithAuthority,
  parseRemediationPathSet,
  parseRemediationState as parseRemediationStateWithAuthority,
  parseRepositorySnapshotWitness,
  parseStagedTemporaryIndex as parseStagedTemporaryIndexWithAuthority,
  parseVerifiedIndexInstallation as parseVerifiedIndexInstallationWithAuthority,
  parseVerifiedTemporaryIndex as parseVerifiedTemporaryIndexWithAuthority,
  prepareLiteralGitPathspec,
  prepareVerifiedIndexInstallation as prepareVerifiedIndexInstallationWithAuthority,
  recoveryReceiptFor,
  reduceRemediation,
  registerSupportPath,
  stageTemporaryIndex,
  startRemediation,
  verifyTemporaryIndex,
  type AuditedPathSet,
  type DirtyPathObservation,
  type FrozenPathAuthority,
  type RegisteredPathAuthority,
  type RemediationEvent,
  type RemediationState,
  type RepositorySnapshotWitness,
  type StagedTemporaryIndex,
  type StandaloneResultPublicationAuthorityResolver,
  type VerifiedIndexInstallation,
  type VerifiedTemporaryIndex,
} from "../../src/core/remediation-machine";
import { REVIEWER_PROTOCOL_V2, REVIEWER_PROTOCOL_V6, WAVE_REVIEWER_PROTOCOL_V5 } from "../../src/core/reviewer-contract";
import { serializeAdjudicatedStandaloneReview } from "../../src/core/standalone-review-records";
import {
  createCandidateRepositoryWitness,
  prepareDefectFamilyAccounting,
  evaluateInstallableDefectFamilyAccounting,
  parseCandidateRepositoryWitness,
  prepareDefectFamilyVerification,
  type CandidateRepositoryWitness,
  type InstallableDefectFamilyAssessment,
} from "../../src/core/defect-family-accounting";

import {
  digest,
  standaloneFixture,
  standaloneInput,
  standalonePublicationResolver,
  standalonePublicationResolverForScopes,
} from "../fixtures/standalone-remediation-authority";
import { value } from "../fixtures/parse-result";

const jsonRoundTrip = <T>(value: T): unknown => JSON.parse(JSON.stringify(value));


const parseRemediationPathAuthority = (raw: unknown) =>
  parseRemediationPathAuthorityWithAuthority(raw, standalonePublicationResolver());
const parseAuditedPathSet = (raw: unknown) =>
  parseAuditedPathSetWithAuthority(raw, standalonePublicationResolver());
const parseStagedTemporaryIndex = (raw: unknown) =>
  parseStagedTemporaryIndexWithAuthority(raw, standalonePublicationResolver());
const parseVerifiedTemporaryIndex = (raw: unknown) =>
  parseVerifiedTemporaryIndexWithAuthority(raw, standalonePublicationResolver());
function parsedCandidate(raw: unknown): CandidateRepositoryWitness {
  const parsed = parseCandidateRepositoryWitness(raw);
  return parsed.ok ? parsed.value : candidateWitness();
}

const parseVerifiedIndexInstallation = (raw: unknown) => {
  const record = raw as { candidateWitness?: unknown };
  const candidate = parsedCandidate(record.candidateWitness);
  return parseVerifiedIndexInstallationWithAuthority(
    raw,
    standalonePublicationResolver(),
    installableAssessment(),
    candidate,
  );
};
const parseRemediationState = (raw: unknown) => {
  let rawCandidate: unknown;
  try {
    const installation = typeof raw === "object" && raw !== null
      ? Object.getOwnPropertyDescriptor(raw, "installation")?.value
      : undefined;
    rawCandidate = typeof installation === "object" && installation !== null
      ? Object.getOwnPropertyDescriptor(installation, "candidateWitness")?.value
      : undefined;
  } catch {
    rawCandidate = undefined;
  }
  const candidate = parsedCandidate(rawCandidate);
  return parseRemediationStateWithAuthority(
    raw,
    standalonePublicationResolver(),
    installableAssessment(),
    candidate,
  );
};

function repositoryWitness(offset = 0): RepositorySnapshotWitness {
  return value(parseRepositorySnapshotWitness({
    baseTreeDigest: digest(10 + offset),
    indexDigest: digest(20 + offset),
    worktreeDigest: digest(30 + offset),
  }));
}

function installableAssessment(): InstallableDefectFamilyAssessment {
  const accounting = value(prepareDefectFamilyAccounting(standaloneFixture().input.standaloneResult, { kind: "not-required" }));
  const plan = value(prepareDefectFamilyVerification(accounting, null));
  return value(evaluateInstallableDefectFamilyAccounting(plan, candidateWitness(), {
    auditedInstalledPaths: remediationPaths, dirtyOrStagedPaths: remediationPaths,
  }, []));
}

function candidateWitness(repository = repositoryWitness()): CandidateRepositoryWitness {
  return value(createCandidateRepositoryWitness({
    kind: "candidate-repository-witness",
    repositoryRoot: "/repo",
    workspaceDigest: digest(90),
    pathCount: remediationPaths.length,
    observedPaths: remediationPaths,
    gitWitness: repository,
    generatedReportExclusions: [],
  }));
}

function prepareVerifiedIndexInstallation(
  index: VerifiedTemporaryIndex,
  effectId: unknown,
  repository = repositoryWitness(),
) {
  return prepareVerifiedIndexInstallationWithAuthority(
    index,
    installableAssessment(),
    effectId,
    repository,
    candidateWitness(repository),
  );
}

function frozenAuthority(): FrozenPathAuthority {
  return value(freezePathAuthority(standaloneInput()));
}

function registeredAuthority(): RegisteredPathAuthority {
  return value(registerSupportPath(frozenAuthority(), "engine/tests/regression.test.ts"));
}

const observations = Object.freeze([
  { path: "engine/tests/regression.test.ts", change: "added", nodeKind: "file" },
  { path: "src/deleted.ts", change: "deleted", nodeKind: "missing" },
  { path: "src/main.ts", change: "modified", nodeKind: "file" },
] as const);

const remediationPaths = Object.freeze([
  "engine/tests/regression.test.ts",
  "src/deleted.ts",
  "src/main.ts",
]);

function audited(
  authority = registeredAuthority(),
  preexistingStagedPaths: readonly string[] = [],
): AuditedPathSet {
  return value(auditRemediationPaths(authority, {
    expectedDirtyPaths: remediationPaths,
    actualDirtyPaths: observations,
    preexistingStagedPaths,
    repositoryWitness: repositoryWitness(),
  }));
}

function staged(audit = audited()): StagedTemporaryIndex {
  return value(stageTemporaryIndex(audit, digest(40), repositoryWitness()));
}

function verified(stage = staged()): VerifiedTemporaryIndex {
  return value(verifyTemporaryIndex(stage, {
    actualTemporaryIndexStagedPaths: remediationPaths,
    actualIndexDigest: digest(40),
    currentRepositoryWitness: repositoryWitness(),
  }));
}

function installation(index = verified()): VerifiedIndexInstallation {
  return value(prepareVerifiedIndexInstallation(index, "effect.install-1", repositoryWitness()));
}

function installedReceipt(prepared = installation()) {
  return {
    kind: "verified-index-installed",
    effectId: prepared.intent.effectId,
    runId: prepared.intent.runId,
    indexDigest: prepared.intent.indexDigest,
    witnessDigest: prepared.intent.witnessDigest,
  } as const;
}

function lifecycleStates() {
  const start = value(startRemediation(standaloneInput()));
  const registered = value(reduceRemediation(start, {
    kind: "support-path-registered",
    path: "engine/tests/regression.test.ts",
  }));
  if (registered.state !== "paths-registered") throw new Error("registration fixture failed");
  const audit = audited(registered.authority);
  const auditedState = value(reduceRemediation(registered, { kind: "audit-succeeded", audited: audit }));
  const stage = staged(audit);
  const stagedState = value(reduceRemediation(auditedState, { kind: "temporary-index-staged", staged: stage }));
  const index = verified(stage);
  const verifiedState = value(reduceRemediation(stagedState, { kind: "staged-set-verified", verified: index }));
  const prepared = installation(index);
  const done = value(reduceRemediation(verifiedState, {
    kind: "index-installed",
    installation: prepared,
    receipt: installedReceipt(prepared),
  }));
  return { start, registered, auditedState, stagedState, verifiedState, done, audit, stage, index, prepared };
}

const safeName = fc.stringMatching(/^[a-z][a-z0-9-]{0,15}$/);
const safePath = safeName.map((name) => `src/${name}.ts`);

describe("canonical remediation authority and path algebra", () => {
  it("starts only from a parser-accepted authoritative standalone result", () => {
    const started = value(startRemediation(standaloneInput()));
    expect(started.state).toBe("authority-frozen");
    expect(started.authority.reviewedScope.paths).toEqual(["src/deleted.ts", "src/main.ts"]);

    expect(freezePathAuthority({
      runId: "run.arbitrary",
      reviewedScope: ["outside/caller-selected.ts"],
    }).ok).toBe(false);
    const authoritativeInput = standaloneInput();
    const forgedSchemaV1 = JSON.parse(serializeAdjudicatedStandaloneReview(authoritativeInput.standaloneResult));
    expect(freezePathAuthority({
      standaloneResult: forgedSchemaV1,
      publicationReceipt: authoritativeInput.publicationReceipt,
    }).ok).toBe(false);
    expect(freezePathAuthority({
      ...authoritativeInput,
      publicationReceipt: { ...authoritativeInput.publicationReceipt, effectId: "effect:foreign-publication" },
    }).ok).toBe(false);
    expect(freezePathAuthority({
      standaloneResult: {
        run_id: "run.historical", scope: ["outside/caller-selected.ts"],
        surviving_critical_findings: [], advisory_findings: [], refuted_critical_findings: [], panel: null,
      },
      publicationReceipt: standaloneInput().publicationReceipt,
    }).ok).toBe(false);
  });

  it("accepts a critical-bearing LC-2 fixture only through its trusted result publication", () => {
    const fixture = standaloneFixture(["src/main.ts", "src/deleted.ts"], true);
    expect(fixture.input.standaloneResult.survivingCriticals).toHaveLength(1);
    const authority = value(freezePathAuthority(fixture.input));
    expect(parseRemediationPathAuthorityWithAuthority(
      jsonRoundTrip(authority),
      fixture.publicationResolver,
    ).ok).toBe(true);
    expect(parseRemediationPathAuthority(jsonRoundTrip(authority)).ok).toBe(false);
  });

  it("round-trips every generated canonical repository-relative path", () => {
    fc.assert(fc.property(safePath, (path) => {
      const parsed = parseCanonicalRepositoryRelativePath(path);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value).toBe(path);
    }));
  });

  it("rejects traversal, separators, whitespace, NUL, CR, and LF attacks", () => {
    fc.assert(fc.property(safeName, (name) => {
      const attacks = [
        `/tmp/${name}`,
        `C:\\repo\\${name}`,
        `..\\${name}`,
        `../${name}`,
        `src/../${name}`,
        `./src/${name}`,
        `src//${name}`,
        `src\\${name}`,
        ` src/${name}`,
        `src/${name} `,
        `src/${name}\0evil`,
        `src/${name}\rmalicious`,
        `src/${name}\nmalicious`,
      ];
      for (const attack of attacks) expect(parseCanonicalRepositoryRelativePath(attack).ok, attack).toBe(false);
    }));
  });

  it("conserves set identity and digest across arbitrary permutations", () => {
    fc.assert(fc.property(
      fc.uniqueArray(safePath, { minLength: 1, maxLength: 20 }),
      fc.integer(),
      (paths, seed) => {
        const rotation = Math.abs(seed) % paths.length;
        const permuted = [...paths.slice(rotation), ...paths.slice(0, rotation)].reverse();
        const left = value(parseRemediationPathSet(paths));
        const right = value(parseRemediationPathSet(permuted));
        expect(right.paths).toEqual(left.paths);
        expect(right.digest).toBe(left.digest);
        expect(Object.isFrozen(right.paths)).toBe(true);
      },
    ));
  });

  it("rejects duplicates rather than silently collapsing authority", () => {
    fc.assert(fc.property(safePath, (path) => {
      const parsed = parseRemediationPathSet([path, path]);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error.duplicates).toEqual([path]);
    }));
  });

  it("reports exact missing and unexpected sets", () => {
    const expected = value(parseRemediationPathSet(["src/a.ts", "src/b.ts"]));
    const actual = value(parseRemediationPathSet(["src/b.ts", "src/c.ts"]));
    const compared = compareExactPathSets(expected, actual);
    expect(compared.ok).toBe(false);
    if (!compared.ok) {
      expect(compared.error.missing).toEqual(["src/a.ts"]);
      expect(compared.error.unexpected).toEqual(["src/c.ts"]);
    }
  });

  it("requires explicit support registration without mutating predecessor authority", () => {
    const authority = frozenAuthority();
    const registered = value(registerSupportPath(authority, "engine/tests/regression.test.ts"));
    expect(registered.registeredSupportPaths.paths).toEqual(["engine/tests/regression.test.ts"]);
    expect(registered.authorizedPaths.paths).toEqual(remediationPaths);
    expect(authority.registeredSupportPaths.paths).toEqual([]);
  });

  it("conserves registered authority across support-path permutations", () => {
    fc.assert(fc.property(safeName, safeName, (leftName, rightName) => {
      fc.pre(leftName !== rightName);
      const initial = frozenAuthority();
      const left = `engine/tests/${leftName}.test.ts`;
      const right = `engine/tests/${rightName}.test.ts`;
      const leftThenRight = value(registerSupportPath(value(registerSupportPath(initial, left)), right));
      const rightThenLeft = value(registerSupportPath(value(registerSupportPath(initial, right)), left));
      expect(leftThenRight.authorizedPaths.paths).toEqual(rightThenLeft.authorizedPaths.paths);
      expect(leftThenRight.digest).toBe(rightThenLeft.digest);
    }));
  });

  it("canonically rejects every Loom evidence and Run Directory layout at freeze and registration", () => {
    const attacks = [
      ".git/index",
      ".claude/state/active_task_graph.json",
      ".claude/reviews/packets/run.x/T5.json",
      ".claude/reviews/panel-runs/run.x/outcomes.json",
      ".claude/reviews/review-runs/run.x/result.json",
      ".claude/reviews/review-and-fix-runs/run.x/result.json",
      ".claude/specs/2026-x/panel-runs/run.x/manifest.json",
      ".claude/specs/2026-x/review-runs/run.x/result.json",
      ".claude/custom/wave-gate-runs/run.x/events.json",
      ".claude/custom/orchestration-runs/run.x/checkpoint.json",
      // The Pi harness's twins, which the policy before loom#198 Cause 2 let through.
      ".pi/state/active_task_graph.json",
      ".pi/reviews/review-and-fix-runs/run.x/result.json",
      ".pi/specs/2026-x/panel-runs/run.x/manifest.json",
    ];
    for (const attack of attacks) {
      expect(freezePathAuthority(standaloneInput([attack])).ok, `freeze ${attack}`).toBe(false);
      expect(registerSupportPath(frozenAuthority(), attack).ok, `register ${attack}`).toBe(false);
    }
    expect(registerSupportPath(frozenAuthority(), ".gitignore").ok).toBe(true);
  });

  describe("the exclusion policy a path authority records", () => {
    // The policy text before loom#198 Cause 2: only the Claude Code harness's directories.
    const LEGACY_POLICY = [
      ".git metadata",
      ".claude/state",
      ".claude/reviews (packets, review runs, panel runs, and review-and-fix runs)",
      ".claude/specs/<spec>/panel-runs",
      ".claude/**/{panel-runs,review-runs,review-and-fix-runs,wave-gate-runs,orchestration-runs}",
    ];
    const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
    /** The authority as recorded under `exclusionPolicyDigest`, re-sealed the way the engine seals one. */
    const recordedUnder = (exclusionPolicyDigest: string): Record<string, unknown> => {
      const raw = jsonRoundTrip(registeredAuthority()) as Record<string, unknown> & {
        sourcePublicationAuthority: { digest: string };
        reviewedScope: { digest: string };
        registeredSupportPaths: { digest: string };
        authorizedPaths: { digest: string };
      };
      return {
        ...raw,
        exclusionPolicyDigest,
        digest: sha256(JSON.stringify({
          runId: raw.runId,
          sourceResultDigest: raw.sourceResultDigest,
          sourcePublicationAuthorityDigest: raw.sourcePublicationAuthority.digest,
          reviewedScopeDigest: raw.reviewedScope.digest,
          registeredSupportPathsDigest: raw.registeredSupportPaths.digest,
          authorizedPathsDigest: raw.authorizedPaths.digest,
          exclusionPolicyDigest,
        })),
      };
    };

    it("records the digest of the one evidence table its predicate interprets, which names both harnesses", () => {
      expect(ENGINE_EVIDENCE_POLICY).toEqual({
        schemaVersion: 1,
        gitMetadataRoot: ".git",
        stateRoots: [".claude/state", ".pi/state"],
        runDirectoryRoots: [".claude/reviews", ".pi/reviews"],
        runLayoutsUnder: {
          harnesses: [".claude", ".pi"],
          layouts: ["panel-runs", "review-runs", "review-and-fix-runs", "wave-gate-runs", "orchestration-runs"],
        },
      });
      expect(registeredAuthority().exclusionPolicyDigest).toBe(sha256(JSON.stringify(ENGINE_EVIDENCE_POLICY)));
    });

    it("keeps an authority recorded under the legacy policy readable, and refuses any other policy", () => {
      expect(parseRemediationPathAuthority(recordedUnder(sha256(JSON.stringify(LEGACY_POLICY)))).ok).toBe(true);
      expect(parseRemediationPathAuthority(recordedUnder(digest(997)))).toMatchObject({
        ok: false, error: expect.objectContaining({ message: expect.stringContaining("exclusion policy has drifted") }),
      });
    });
  });

  it("strictly rehydrates standalone-bound authority and rejects source or nested digest drift", () => {
    const authority = registeredAuthority();
    const parsed = value(parseRemediationPathAuthority(jsonRoundTrip(authority)));
    expect(parsed.digest).toBe(authority.digest);
    expect(registerSupportPath(parsed, "engine/tests/second.test.ts").ok).toBe(true);

    const sourceDrift = jsonRoundTrip(authority) as Record<string, unknown>;
    sourceDrift.sourceResultDigest = digest(999);
    expect(parseRemediationPathAuthority(sourceDrift).ok).toBe(false);

    const scopeDrift = jsonRoundTrip(authority) as { reviewedScope: { paths: string[] } };
    scopeDrift.reviewedScope.paths.push("outside.ts");
    expect(parseRemediationPathAuthority(scopeDrift).ok).toBe(false);

    const publicationDrift = jsonRoundTrip(authority) as {
      sourcePublicationAuthority: { publicationReceipt: { artifacts: Array<{ digest: string }> } };
    };
    publicationDrift.sourcePublicationAuthority.publicationReceipt.artifacts[0]!.digest = digest(998);
    expect(parseRemediationPathAuthority(publicationDrift).ok).toBe(false);
  });

  it("reads a schema-2 result under each protocol a standalone review registers, and under no other", () => {
    const authority = jsonRoundTrip(registeredAuthority()) as Record<string, unknown> & { sourceResultJson: string };
    const { schema_version: _one, ...result } = JSON.parse(authority.sourceResultJson) as Record<string, unknown>;
    const refusedAt = (reviewer_protocol: unknown): string | null => {
      const parsed = parseRemediationPathAuthority({ ...authority, sourceResultJson: JSON.stringify({ schema_version: 2, reviewer_protocol, ...result }, null, 2) });
      return parsed.ok ? null : parsed.error.field;
    };
    // The result itself is read; only the publication, which named the original bytes, no longer matches.
    for (const protocol of [REVIEWER_PROTOCOL_V2, REVIEWER_PROTOCOL_V6]) expect(refusedAt(protocol)).toBe("sourcePublicationAuthority");
    for (const protocol of [WAVE_REVIEWER_PROTOCOL_V5, { ...REVIEWER_PROTOCOL_V6, version: 7 }, null]) expect(refusedAt(protocol)).toBe("sourceResultJson");
  });

  it("reads the result of a restarted review (ADR-0204), and no other field a result does not have", () => {
    const authority = jsonRoundTrip(registeredAuthority()) as Record<string, unknown> & { sourceResultJson: string };
    const refusedWith = (more: Readonly<Record<string, unknown>>): string | null => {
      const parsed = parseRemediationPathAuthority({ ...authority, sourceResultJson: JSON.stringify({ ...JSON.parse(authority.sourceResultJson), ...more }, null, 2) });
      return parsed.ok ? null : parsed.error.field;
    };
    // The result itself is read; only the publication, which named the original bytes, no longer matches.
    expect(refusedWith({ restarted_slots: [{ slot_id: "slot-1:restart-1", role: "code-reviewer", restarts: 1 }] })).toBe("sourcePublicationAuthority");
    expect(refusedWith({ restarted: [] })).toBe("sourceResultJson");
    // A field that is there is read as what it says: no slot, and a count its id denies.
    expect(refusedWith({ restarted_slots: [] })).toBe("sourceResultJson");
    expect(refusedWith({ restarted_slots: [{ slot_id: "slot-1:restart-1", role: "code-reviewer", restarts: 2 }] })).toBe("sourceResultJson");
  });

  it("rejects self-consistent caller publication JSON unless trusted LC-2 authority resolves it", () => {
    const foreignScope = ["src/caller-fabricated-result.ts"] as const;
    const foreign = value(freezePathAuthority(standaloneInput(foreignScope)));
    const rawForeign = jsonRoundTrip(foreign);

    expect(parseRemediationPathAuthorityWithAuthority(
      rawForeign,
      standalonePublicationResolver(),
    ).ok).toBe(false);

    const fabricatedResolver = (() => ({
      ok: true,
      value: (rawForeign as { sourcePublicationAuthority: unknown }).sourcePublicationAuthority,
    })) as unknown as StandaloneResultPublicationAuthorityResolver;
    expect(parseRemediationPathAuthorityWithAuthority(rawForeign, fabricatedResolver).ok).toBe(false);

    expect(parseRemediationPathAuthorityWithAuthority(
      rawForeign,
      standalonePublicationResolver(foreignScope),
    ).ok).toBe(true);
  });
});

describe("literal NUL Git path contract", () => {
  it("preserves valid pathspec-looking repository filenames only in literal NUL stdin", () => {
    const authority = value(freezePathAuthority(
      standaloneInput([":(glob)**", "src/*.ts", "src/[abc].ts", "--option-like"]),
    ));
    const audit = value(auditRemediationPaths(authority, {
      expectedDirtyPaths: [":(glob)**", "src/*.ts", "src/[abc].ts", "--option-like"],
      actualDirtyPaths: [
        { path: ":(glob)**", change: "modified", nodeKind: "file" },
        { path: "src/*.ts", change: "modified", nodeKind: "file" },
        { path: "src/[abc].ts", change: "modified", nodeKind: "file" },
        { path: "--option-like", change: "modified", nodeKind: "file" },
      ],
      preexistingStagedPaths: [],
      repositoryWitness: repositoryWitness(),
    }));
    const contract = value(prepareLiteralGitPathspec(audit));
    expect(contract.globalArgs).toEqual(["--literal-pathspecs"]);
    expect(contract.pathspecArgs).toEqual(["--pathspec-from-file=-", "--pathspec-file-nul"]);
    expect([...contract.globalArgs, ...contract.pathspecArgs].some((arg) => audit.paths.paths.includes(arg as never))).toBe(false);
    const decoded = Buffer.from(contract.manifest.bytes).toString("utf8").split("\0").slice(0, -1);
    expect(decoded).toEqual(audit.paths.paths);
    expect(contract.manifest.bytes.at(-1)).toBe(0);
  });

  it("strictly rehydrates the fixed contract and rejects selector or byte tampering", () => {
    const contract = value(prepareLiteralGitPathspec(audited()));
    expect(parseFixedGitPathspecContract(jsonRoundTrip(contract)).ok).toBe(true);

    const args = jsonRoundTrip(contract) as { globalArgs: string[] };
    args.globalArgs.push("src/*.ts");
    expect(parseFixedGitPathspecContract(args).ok).toBe(false);

    const bytes = jsonRoundTrip(contract) as { manifest: { bytes: number[] } };
    bytes.manifest.bytes[0] = 0;
    expect(parseFixedGitPathspecContract(bytes).ok).toBe(false);
  });
});

describe("exact audited, dirty, and staged evidence", () => {
  it("represents additions, modifications, both rename sides, deletion, and absence without symlinks", () => {
    if (false) {
      const path = value(parseCanonicalRepositoryRelativePath("src/impossible.ts"));
      // @ts-expect-error Present changes can only describe a regular file.
      const presentButMissing: DirtyPathObservation = { path, change: "added", nodeKind: "missing" };
      // @ts-expect-error Absent changes can only describe a missing node.
      const absentButPresent: DirtyPathObservation = { path, change: "deleted", nodeKind: "file" };
      void [presentButMissing, absentButPresent];
    }
    const cases = [
      { path: "a", change: "added", nodeKind: "file" },
      { path: "b", change: "modified", nodeKind: "file" },
      { path: "c", change: "renamed-from", nodeKind: "missing" },
      { path: "d", change: "renamed-to", nodeKind: "file" },
      { path: "e", change: "deleted", nodeKind: "missing" },
      { path: "f", change: "absent", nodeKind: "missing" },
    ] as const;
    for (const observation of cases) expect(parseDirtyPathObservation(observation).ok).toBe(true);
    for (const change of PATH_PRESENT_CHANGES) {
      expect(parseDirtyPathObservation({ path: "x", change, nodeKind: "missing" }).ok).toBe(false);
    }
    for (const change of PATH_ABSENT_CHANGES) {
      expect(parseDirtyPathObservation({ path: "x", change, nodeKind: "file" }).ok).toBe(false);
    }
  });

  it("rejects every symlink observation", () => {
    fc.assert(fc.property(safePath, fc.constantFrom(
      "added", "modified", "renamed-from", "renamed-to", "deleted", "absent",
    ), (path, change) => {
      expect(parseDirtyPathObservation({ path, change, nodeKind: "symlink" }).ok).toBe(false);
    }));
  });

  it("is permutation invariant and publishes exact audited=dirty evidence", () => {
    fc.assert(fc.property(fc.integer(), (seed) => {
      const rotation = Math.abs(seed) % observations.length;
      const actualDirtyPaths = [...observations.slice(rotation), ...observations.slice(0, rotation)];
      const result = value(auditRemediationPaths(registeredAuthority(), {
        expectedDirtyPaths: [...remediationPaths].reverse(),
        actualDirtyPaths,
        preexistingStagedPaths: [],
        repositoryWitness: repositoryWitness(),
      }));
      expect(result.evidence.kind).toBe("audited-dirty-evidence");
      expect(result.evidence.auditedEqualsDirty.expectedDigest)
        .toBe(result.evidence.auditedEqualsDirty.actualDigest);
      expect(result.digest).toBe(audited().digest);
    }));
  });

  it("accepts only authorized pre-existing staged paths already represented by the audited dirty set", () => {
    const audit = audited(registeredAuthority(), ["src/main.ts"]);
    expect(audit.evidence.preexistingStagedPaths.paths).toEqual(["src/main.ts"]);
    expect(audit.evidence.preexistingStagedWithinAudited.subset.paths).toEqual(["src/main.ts"]);
    expect(audit.evidence.preexistingStagedWithinAudited.superset.paths).toEqual(remediationPaths);
    const stage = staged(audit);
    const index = value(verifyTemporaryIndex(stage, {
      actualTemporaryIndexStagedPaths: remediationPaths,
      actualIndexDigest: digest(40),
      currentRepositoryWitness: repositoryWitness(),
    }));
    expect(index.evidence.kind).toBe("audited-dirty-temporary-index-evidence");
    expect(index.evidence.auditedEqualsDirty.expectedDigest).toBe(index.evidence.auditedEqualsDirty.actualDigest);
    expect(index.evidence.auditedEqualsTemporaryIndexStaged.expectedDigest)
      .toBe(index.evidence.auditedEqualsTemporaryIndexStaged.actualDigest);
    expect(index.evidence.temporaryIndexStagedPaths.paths).toEqual(remediationPaths);
  });

  it("blocks without mutation authority and identifies every unrelated pre-existing staged path", () => {
    const expectedDirtyPaths = [...remediationPaths];
    const actualDirtyPaths = observations.map((observation) => ({ ...observation }));
    const preexistingStagedPaths = ["src/main.ts", "user/also-staged.ts", "user/preserved.ts"];
    const immutableInputBefore = JSON.stringify({ expectedDirtyPaths, actualDirtyPaths, preexistingStagedPaths });
    const result = auditRemediationPaths(registeredAuthority(), {
      expectedDirtyPaths,
      actualDirtyPaths,
      preexistingStagedPaths,
      repositoryWitness: repositoryWitness(),
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify({ expectedDirtyPaths, actualDirtyPaths, preexistingStagedPaths })).toBe(immutableInputBefore);
    if (!result.ok) {
      expect(result.error.unauthorizedPreexistingStagedPaths).toEqual([
        "user/also-staged.ts",
        "user/preserved.ts",
      ]);
      expect(result.error.preexistingStagedPathsOutsideAudited).toEqual([
        "user/also-staged.ts",
        "user/preserved.ts",
      ]);
    }
  });

  it("rejects an authorized pre-existing staged path that is outside the exact audited dirty set", () => {
    const result = auditRemediationPaths(registeredAuthority(), {
      expectedDirtyPaths: ["src/main.ts"],
      actualDirtyPaths: [{ path: "src/main.ts", change: "modified", nodeKind: "file" }],
      preexistingStagedPaths: ["src/deleted.ts"],
      repositoryWitness: repositoryWitness(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.unauthorizedPreexistingStagedPaths).toEqual([]);
      expect(result.error.preexistingStagedPathsOutsideAudited).toEqual(["src/deleted.ts"]);
    }
  });

  it("fails closed and identifies unauthorized dirty and excluded evidence paths", () => {
    const result = auditRemediationPaths(registeredAuthority(), {
      expectedDirtyPaths: ["src/main.ts", "outside/user.ts"],
      actualDirtyPaths: [
        { path: "src/main.ts", change: "modified", nodeKind: "file" },
        { path: "outside/user.ts", change: "modified", nodeKind: "file" },
        { path: ".claude/specs/x/panel-runs/run.x/result.json", change: "modified", nodeKind: "file" },
      ],
      preexistingStagedPaths: [".claude/state/active_task_graph.json"],
      repositoryWitness: repositoryWitness(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.unauthorizedDirtyPaths).toEqual([
        ".claude/specs/x/panel-runs/run.x/result.json",
        "outside/user.ts",
      ]);
      expect(result.error.excludedEvidencePaths).toEqual([
        ".claude/specs/x/panel-runs/run.x/result.json",
        ".claude/state/active_task_graph.json",
      ]);
    }
  });

  it("fails exact audit on every missing or surplus dirty path", () => {
    fc.assert(fc.property(fc.boolean(), (surplus) => {
      const result = auditRemediationPaths(registeredAuthority(), {
        expectedDirtyPaths: surplus ? ["src/main.ts"] : ["src/main.ts", "src/deleted.ts"],
        actualDirtyPaths: surplus
          ? [
              { path: "src/main.ts", change: "modified", nodeKind: "file" },
              { path: "src/deleted.ts", change: "deleted", nodeKind: "missing" },
            ]
          : [{ path: "src/main.ts", change: "modified", nodeKind: "file" }],
        preexistingStagedPaths: [],
        repositoryWitness: repositoryWitness(),
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(surplus ? result.error.unexpectedPaths : result.error.missingPaths)
        .toEqual(["src/deleted.ts"]);
    }));
  });

  it("rejects both missing subsets and surplus temporary-index staging without changing the staged witness", () => {
    const stage = staged();
    const stageBefore = JSON.stringify(stage);
    const missing = verifyTemporaryIndex(stage, {
      actualTemporaryIndexStagedPaths: remediationPaths.slice(1),
      actualIndexDigest: digest(40),
      currentRepositoryWitness: repositoryWitness(),
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.pathMismatch?.missing).toEqual([remediationPaths[0]]);

    const surplus = verifyTemporaryIndex(stage, {
      actualTemporaryIndexStagedPaths: [...remediationPaths, "outside.ts"],
      actualIndexDigest: digest(40),
      currentRepositoryWitness: repositoryWitness(),
    });
    expect(surplus.ok).toBe(false);
    if (!surplus.ok) expect(surplus.error.pathMismatch?.unexpected).toEqual(["outside.ts"]);
    expect(JSON.stringify(stage)).toBe(stageBefore);
  });
});

const PATH_PRESENT_CHANGES = ["added", "modified", "renamed-to"] as const;
const PATH_ABSENT_CHANGES = ["renamed-from", "deleted", "absent"] as const;

describe("nominal proof chain, durable parsers, and TOCTOU", () => {
  it("requires all current P3 fields after discriminant narrowing", () => {
    const prepared = installation();
    if (prepared.schemaVersion === 2) {
      const assessment: InstallableDefectFamilyAssessment = prepared.assessment;
      const candidate: CandidateRepositoryWitness = prepared.candidateWitness;
      expect(assessment).toBeDefined();
      expect(candidate).toBeDefined();
      const { assessment: _assessment, ...missingAssessment } = prepared;
      const { candidateWitness: _candidate, ...missingCandidate } = prepared;
      if (false) {
        // @ts-expect-error Current installation cannot omit assessment authority.
        const noAssessment: VerifiedIndexInstallation = missingAssessment;
        // @ts-expect-error Current installation cannot omit candidate authority.
        const noCandidate: VerifiedIndexInstallation = missingCandidate;
        // @ts-expect-error Current authority cannot be relabeled as historical authority.
        const relabeled: VerifiedIndexInstallation = { ...prepared, schemaVersion: 1 };
        void [noAssessment, noCandidate, relabeled];
      }
    }
  });

  it("rejects every nonempty subset of missing v2 authority fields without downgrading", () => {
    const prepared = installation();
    fc.assert(fc.property(fc.subarray([
      "assessment", "assessmentDigest", "candidateWitness", "candidateWitnessDigest",
    ], { minLength: 1 }), (missing) => {
      const raw = jsonRoundTrip(prepared) as Record<string, unknown>;
      for (const field of missing) delete raw[field];
      expect(parseVerifiedIndexInstallation(raw).ok).toBe(false);
      expect(inspectVerifiedIndexInstallation(raw as unknown as VerifiedIndexInstallation).ok).toBe(false);
    }));
  });

  it("reads completed legacy installation facts without minting reinstall or transition authority", () => {
    const states = lifecycleStates();
    const prepared = states.prepared;
    const identity = { verifiedIndexDigest: prepared.verifiedIndexDigest, intent: prepared.intent };
    const legacy = {
      schemaVersion: 1,
      kind: "verified-index-installation",
      verified: prepared.verified,
      ...identity,
      digest: createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
    };
    const historical = value(parseVerifiedIndexInstallationWithAuthority(legacy, standalonePublicationResolver()));
    expect(historical.schemaVersion).toBe(1);
    expect(inspectVerifiedIndexInstallation(historical).ok).toBe(false);
    expect(reduceRemediation(states.verifiedState, {
      kind: "index-installed", installation: historical, receipt: installedReceipt(prepared),
    }).ok).toBe(false);
    const done = jsonRoundTrip(states.done) as Record<string, unknown>;
    done.installation = legacy;
    delete done.defectFamilyAssessment;
    const parsed = value(parseRemediationStateWithAuthority(done, standalonePublicationResolver()));
    expect(parsed.state).toBe("done");
    expect(jsonRoundTrip(parsed)).toEqual(done);
    expect(reduceRemediation(parsed, {
      kind: "index-installed", installation: prepared, receipt: installedReceipt(prepared),
    }).ok).toBe(false);
    expect(parseVerifiedIndexInstallationWithAuthority({ ...legacy, assessment: installableAssessment() },
      standalonePublicationResolver()).ok).toBe(false);
  });

  it("fails closed on hostile installation casts and descriptor proxies", () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    let effects = 0;
    const accessor = { get schemaVersion() { effects++; throw new Error("accessor ran"); } };
    for (const raw of [accessor, revoked.proxy, new Proxy({}, {
      getOwnPropertyDescriptor() { throw new Error("descriptor trap"); },
    })]) {
      expect(inspectVerifiedIndexInstallation(raw as VerifiedIndexInstallation).ok).toBe(false);
      expect(() => parseVerifiedIndexInstallationWithAuthority(raw, standalonePublicationResolver())).not.toThrow();
      expect(parseVerifiedIndexInstallationWithAuthority(raw, standalonePublicationResolver()).ok).toBe(false);
    }
    expect(effects).toBe(0);
  });

  it("makes only audited staging and only verified installation type-correct", () => {
    if (false) {
      // @ts-expect-error Frozen authority lacks the unexported AuditedPathSet nominal brand.
      stageTemporaryIndex(frozenAuthority(), digest(40), repositoryWitness());
      // @ts-expect-error Staged index lacks the unexported VerifiedTemporaryIndex nominal brand.
      prepareVerifiedIndexInstallation(staged(), "effect.invalid", repositoryWitness());
    }
    const forgedAudit = jsonRoundTrip(audited()) as AuditedPathSet;
    const forgedVerified = jsonRoundTrip(verified()) as VerifiedTemporaryIndex;
    expect(stageTemporaryIndex(forgedAudit, digest(40), repositoryWitness()).ok).toBe(false);
    expect(prepareVerifiedIndexInstallation(forgedVerified, "effect.invalid", repositoryWitness()).ok).toBe(false);
  });

  it("strictly rehydrates audited, staged, verified, and installation proofs", () => {
    const audit = value(parseAuditedPathSet(jsonRoundTrip(audited())));
    const stage = value(parseStagedTemporaryIndex(jsonRoundTrip(staged(audit))));
    const index = value(parseVerifiedTemporaryIndex(jsonRoundTrip(verified(stage))));
    const prepared = value(parseVerifiedIndexInstallation(jsonRoundTrip(installation(index))));
    expect(stageTemporaryIndex(audit, digest(41), repositoryWitness()).ok).toBe(true);
    expect(verifyTemporaryIndex(stage, {
      actualTemporaryIndexStagedPaths: remediationPaths,
      actualIndexDigest: digest(40),
      currentRepositoryWitness: repositoryWitness(),
    }).ok).toBe(true);
    expect(prepareVerifiedIndexInstallation(index, "effect.install-2", repositoryWitness()).ok).toBe(true);
    expect(prepared.intent.runId).toBe(index.runId);
  });

  it("recomputes nested proof digests and rejects relationship tampering", () => {
    const auditRaw = jsonRoundTrip(audited()) as { evidence: { digest: string } };
    auditRaw.evidence.digest = digest(800);
    expect(parseAuditedPathSet(auditRaw).ok).toBe(false);

    const stageRaw = jsonRoundTrip(staged()) as { expectedPaths: { paths: string[] } };
    stageRaw.expectedPaths.paths.pop();
    expect(parseStagedTemporaryIndex(stageRaw).ok).toBe(false);

    const verifiedRaw = jsonRoundTrip(verified()) as { evidence: { temporaryIndexStagedPaths: { digest: string } } };
    verifiedRaw.evidence.temporaryIndexStagedPaths.digest = digest(801);
    expect(parseVerifiedTemporaryIndex(verifiedRaw).ok).toBe(false);

    const installRaw = jsonRoundTrip(installation()) as { intent: { witnessDigest: string } };
    installRaw.intent.witnessDigest = digest(802);
    expect(parseVerifiedIndexInstallation(installRaw).ok).toBe(false);
  });

  it("fails TOCTOU at staging, verification, and installation for every witness component", () => {
    fc.assert(fc.property(fc.constantFrom("baseTreeDigest", "indexDigest", "worktreeDigest"), (field) => {
      const current = repositoryWitness();
      const drifted = value(parseRepositorySnapshotWitness({
        baseTreeDigest: field === "baseTreeDigest" ? digest(101) : current.baseTreeDigest,
        indexDigest: field === "indexDigest" ? digest(102) : current.indexDigest,
        worktreeDigest: field === "worktreeDigest" ? digest(103) : current.worktreeDigest,
      }));
      expect(stageTemporaryIndex(audited(), digest(40), drifted).ok).toBe(false);
      const stage = staged();
      expect(verifyTemporaryIndex(stage, {
        actualTemporaryIndexStagedPaths: remediationPaths,
        actualIndexDigest: digest(40),
        currentRepositoryWitness: drifted,
      }).ok).toBe(false);
      expect(prepareVerifiedIndexInstallation(verified(stage), "effect.install-2", drifted).ok).toBe(false);
    }));
  });

  it("does not throw while checking digest presence on hostile repository witness proxies", () => {
    const hostile = new Proxy({}, {
      getOwnPropertyDescriptor: () => { throw new TypeError("repository witness descriptor revoked"); },
    });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    for (const raw of [hostile, revoked.proxy]) {
      expect(() => parseRepositorySnapshotWitness(raw)).not.toThrow();
      const parsed = parseRepositorySnapshotWitness(raw);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error.field).toBe("repositoryWitness");
    }
  });
});

describe("durable LC-3 lifecycle and recovery", () => {
  it("rejects structurally forged states until the strict parser re-mints them", () => {
    const start = lifecycleStates().start;
    const forged = { ...start } as RemediationState;
    expect(reduceRemediation(forged, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.forged",
      effectId: "effect.forged",
      message: "must not transition",
    }).ok).toBe(false);

    const parsed = value(parseRemediationState(jsonRoundTrip(start)));
    expect(reduceRemediation(parsed, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.parsed",
      effectId: "effect.parsed",
      message: "parser-minted state",
    }).ok).toBe(true);
  });

  it("continues after JSON rehydration from every LC-3 state", () => {
    const initial = lifecycleStates();

    const start = value(parseRemediationState(jsonRoundTrip(initial.start)));
    expect(reduceRemediation(start, { kind: "support-path-registered", path: "engine/tests/other.test.ts" }).ok).toBe(true);

    const registered = value(parseRemediationState(jsonRoundTrip(initial.registered)));
    if (registered.state !== "paths-registered") throw new Error("expected paths-registered");
    const reparsedAudit = audited(registered.authority);
    expect(reduceRemediation(registered, { kind: "audit-succeeded", audited: reparsedAudit }).ok).toBe(true);

    const auditedState = value(parseRemediationState(jsonRoundTrip(initial.auditedState)));
    if (auditedState.state !== "audited") throw new Error("expected audited");
    const reparsedStage = staged(auditedState.audited);
    expect(reduceRemediation(auditedState, { kind: "temporary-index-staged", staged: reparsedStage }).ok).toBe(true);

    const stagedState = value(parseRemediationState(jsonRoundTrip(initial.stagedState)));
    if (stagedState.state !== "staged-temporary-index") throw new Error("expected staged");
    const reparsedVerified = verified(stagedState.staged);
    expect(reduceRemediation(stagedState, { kind: "staged-set-verified", verified: reparsedVerified }).ok).toBe(true);

    const verifiedState = value(parseRemediationState(jsonRoundTrip(initial.verifiedState)));
    if (verifiedState.state !== "verified") throw new Error("expected verified");
    const reparsedInstall = installation(verifiedState.verified);
    expect(reduceRemediation(verifiedState, {
      kind: "index-installed",
      installation: reparsedInstall,
      receipt: installedReceipt(reparsedInstall),
    }).ok).toBe(true);

    const done = value(parseRemediationState(jsonRoundTrip(initial.done)));
    expect(done.state).toBe("done");
    expect(reduceRemediation(done, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.late",
      effectId: "effect.late",
      message: "late",
    }).ok).toBe(false);
  });

  it("round-trips recovery for every active predecessor state", () => {
    const states = lifecycleStates();
    const predecessors = [states.start, states.registered, states.auditedState, states.stagedState, states.verifiedState];
    predecessors.forEach((predecessor, index) => {
      const blocked = value(reduceRemediation(predecessor, {
        kind: "recoverable-effect-failed",
        recoveryAttemptId: `attempt.${index}`,
        effectId: `effect.failure-${index}`,
        message: "transient adapter failure",
      }));
      const resumedBlocked = value(parseRemediationState(jsonRoundTrip(blocked)));
      expect(resumedBlocked.state).toBe("recoverable-blocked");
      if (resumedBlocked.state !== "recoverable-blocked") return;
      const receipt = value(recoveryReceiptFor(resumedBlocked, `receipt.${index}`));
      const recovered = value(reduceRemediation(resumedBlocked, {
        kind: "recovery-receipt-accepted",
        receipt: jsonRoundTrip(receipt),
      }));
      expect(recovered.state).toBe(predecessor.state);
      expect(recovered.recoveryAttemptIds).toContain(`attempt.${index}`);
      expect(recovered.consumedRecoveryReceiptIds).toContain(`receipt.${index}`);
    });
  });

  it("persists consumed receipt IDs and rejects stale receipts across failures and restarts", () => {
    const { auditedState } = lifecycleStates();
    const firstBlocked = value(reduceRemediation(auditedState, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.first",
      effectId: "effect.retry",
      message: "first failure",
    }));
    if (firstBlocked.state !== "recoverable-blocked") throw new Error("expected blocked");
    const firstReceipt = value(recoveryReceiptFor(firstBlocked, "receipt.first"));
    const firstRecovered = value(reduceRemediation(firstBlocked, {
      kind: "recovery-receipt-accepted",
      receipt: firstReceipt,
    }));
    const restarted = value(parseRemediationState(jsonRoundTrip(firstRecovered)));
    const secondBlocked = value(reduceRemediation(restarted, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.second",
      effectId: "effect.retry",
      message: "second failure",
    }));
    if (secondBlocked.state !== "recoverable-blocked") throw new Error("expected blocked");

    const stale = reduceRemediation(secondBlocked, {
      kind: "recovery-receipt-accepted",
      receipt: firstReceipt,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.kind).toBe("invalid-recovery-receipt");
    expect(recoveryReceiptFor(secondBlocked, "receipt.first").ok).toBe(false);

    const secondReceipt = value(recoveryReceiptFor(secondBlocked, "receipt.second"));
    const secondRecovered = value(reduceRemediation(
      value(parseRemediationState(jsonRoundTrip(secondBlocked))),
      { kind: "recovery-receipt-accepted", receipt: secondReceipt },
    ));
    expect(secondRecovered.consumedRecoveryReceiptIds).toEqual(["receipt.first", "receipt.second"]);
    expect(secondRecovered.recoveryAttemptIds).toEqual(["attempt.first", "attempt.second"]);
  });

  it("rejects property-generated receipt-surplus histories in active, blocked, and done states", () => {
    const states = lifecycleStates();
    const blocked = value(reduceRemediation(states.auditedState, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.cardinality-blocked",
      effectId: "effect.cardinality-blocked",
      message: "blocked",
    }));
    const variants = [
      states.start,
      states.registered,
      states.auditedState,
      states.stagedState,
      states.verifiedState,
      blocked,
      states.done,
    ];

    fc.assert(fc.property(
      fc.constantFrom(...variants),
      fc.integer({ min: 0, max: 5 }),
      fc.integer({ min: 1, max: 3 }),
      (variant, attemptCount, receiptSurplus) => {
        const raw = jsonRoundTrip(variant) as {
          recoveryAttemptIds: string[];
          consumedRecoveryReceiptIds: string[];
        };
        raw.recoveryAttemptIds = Array.from(
          { length: attemptCount },
          (_, index) => `attempt.impossible-${index}`,
        );
        raw.consumedRecoveryReceiptIds = Array.from(
          { length: attemptCount + receiptSurplus },
          (_, index) => `receipt.impossible-${index}`,
        );
        const parsed = parseRemediationState(raw);
        expect(parsed.ok).toBe(false);
        if (!parsed.ok) {
          expect(parsed.error.field).toBe("history");
          expect(parsed.error.message).toContain("more consumed recovery receipts");
        }
      },
    ));
  });

  it("rejects state-specific impossible active, blocked, and done history cardinalities", () => {
    const states = lifecycleStates();
    for (const variant of [states.auditedState, states.done]) {
      const raw = jsonRoundTrip(variant) as {
        recoveryAttemptIds: string[];
        consumedRecoveryReceiptIds: string[];
      };
      raw.recoveryAttemptIds = ["attempt.without-accepted-receipt"];
      raw.consumedRecoveryReceiptIds = [];
      const parsed = parseRemediationState(raw);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error.field).toBe("history");
    }

    const blocked = value(reduceRemediation(states.auditedState, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.equal-history",
      effectId: "effect.equal-history",
      message: "blocked",
    }));
    const blockedRaw = jsonRoundTrip(blocked) as { consumedRecoveryReceiptIds: string[] };
    blockedRaw.consumedRecoveryReceiptIds = ["receipt.equal-history"];
    const parsedBlocked = parseRemediationState(blockedRaw);
    expect(parsedBlocked.ok).toBe(false);
    if (!parsedBlocked.ok) expect(parsedBlocked.error.field).toBe("history");
  });

  it("round-trips repeated blocked recovery failures without fabricating consumed receipts", () => {
    const firstBlocked = value(reduceRemediation(lifecycleStates().auditedState, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.retry-first",
      effectId: "effect.retry-first",
      message: "first recovery attempt failed",
    }));
    const secondBlocked = value(reduceRemediation(firstBlocked, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.retry-second",
      effectId: "effect.retry-second",
      message: "second recovery attempt failed",
    }));
    const reparsedBlocked = value(parseRemediationState(jsonRoundTrip(secondBlocked)));
    if (reparsedBlocked.state !== "recoverable-blocked") throw new Error("expected blocked");
    expect(reparsedBlocked.recoveryAttemptIds).toEqual(["attempt.retry-first", "attempt.retry-second"]);
    expect(reparsedBlocked.consumedRecoveryReceiptIds).toEqual([]);

    const receipt = value(recoveryReceiptFor(reparsedBlocked, "receipt.retry-second"));
    const recovered = value(reduceRemediation(reparsedBlocked, {
      kind: "recovery-receipt-accepted",
      receipt,
    }));
    expect(recovered.recoveryAttemptIds).toEqual(["attempt.retry-first", "attempt.retry-second"]);
    expect(recovered.consumedRecoveryReceiptIds).toEqual(["receipt.retry-second"]);
    expect(parseRemediationState(jsonRoundTrip(recovered)).ok).toBe(true);
  });

  it("requires a fresh recovery attempt identity for each failure", () => {
    const { auditedState } = lifecycleStates();
    const blocked = value(reduceRemediation(auditedState, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.same",
      effectId: "effect.one",
      message: "first",
    }));
    const reused = reduceRemediation(blocked, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.same",
      effectId: "effect.two",
      message: "second",
    });
    expect(reused.ok).toBe(false);
  });

  it("binds receipt ID, attempt, effect, predecessor, witness, run, and digest", () => {
    const blocked = value(reduceRemediation(lifecycleStates().auditedState, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.bound",
      effectId: "effect.bound",
      message: "failure",
    }));
    if (blocked.state !== "recoverable-blocked") throw new Error("expected blocked");
    const receipt = value(recoveryReceiptFor(blocked, "receipt.bound"));
    const mutations = [
      { ...receipt, receiptId: "receipt.foreign" },
      { ...receipt, recoveryAttemptId: "attempt.foreign" },
      { ...receipt, runId: "run.foreign" },
      { ...receipt, effectId: "effect.foreign" },
      { ...receipt, predecessorState: "verified" },
      { ...receipt, witnessDigest: digest(777) },
      { ...receipt, digest: digest(778) },
    ];
    fc.assert(fc.property(fc.constantFrom(...mutations), (mutation) => {
      const result = reduceRemediation(blocked, { kind: "recovery-receipt-accepted", receipt: mutation });
      expect(result.ok).toBe(false);
    }));
  });

  // Every mutation above invalidates the digest, so they are all caught by
  // `parseRecoveryReceipt` and the reducer's cross-field comparison against the
  // CURRENT state is never reached. A cross-run replay is the case that reaches
  // it: a receipt genuinely minted elsewhere is internally consistent, its
  // digest verifies, and its id was never consumed here — nothing before that
  // chain has any reason to refuse it.
  describe("a self-consistent receipt minted for another failure is still foreign", () => {
    const blockedFor = (attempt: string, effect: string) => {
      const blocked = value(reduceRemediation(lifecycleStates().auditedState, {
        kind: "recoverable-effect-failed",
        recoveryAttemptId: attempt,
        effectId: effect,
        message: "failure",
      }));
      if (blocked.state !== "recoverable-blocked") throw new Error("expected blocked");
      return blocked;
    };

    it("refuses a valid receipt bound to a different recovery attempt", () => {
      const mine = blockedFor("attempt.mine", "effect.shared");
      const theirs = blockedFor("attempt.theirs", "effect.shared");
      const foreign = value(recoveryReceiptFor(theirs, "receipt.theirs"));

      // The digest is genuinely valid for the receipt's own fields.
      expect(reduceRemediation(theirs, { kind: "recovery-receipt-accepted", receipt: foreign }).ok).toBe(true);

      const result = reduceRemediation(mine, { kind: "recovery-receipt-accepted", receipt: foreign });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.field).toBe("receipt.recoveryAttemptId");
      expect(result.error.message).toContain("stale or foreign");
    });

    it("refuses a valid receipt bound to a different effect", () => {
      const mine = blockedFor("attempt.shared", "effect.mine");
      const theirs = blockedFor("attempt.shared", "effect.theirs");
      const foreign = value(recoveryReceiptFor(theirs, "receipt.other-effect"));

      const result = reduceRemediation(mine, { kind: "recovery-receipt-accepted", receipt: foreign });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.field).toBe("receipt.effectId");
    });

    it("accepts the receipt that does answer this failure, so the guard is not simply always-refusing", () => {
      const mine = blockedFor("attempt.mine", "effect.mine");
      const own = value(recoveryReceiptFor(mine, "receipt.mine"));

      const result = reduceRemediation(mine, { kind: "recovery-receipt-accepted", receipt: own });

      expect(result.ok).toBe(true);
    });
  });

  it("rejects every undeclared event/state pair and keeps done monotonic", () => {
    const states = lifecycleStates();
    const blocked = value(reduceRemediation(states.auditedState, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.blocked",
      effectId: "effect.blocked",
      message: "blocked",
    }));
    if (blocked.state !== "recoverable-blocked") throw new Error("expected blocked");
    const events: Readonly<Record<RemediationEvent["kind"], RemediationEvent>> = {
      "support-path-registered": { kind: "support-path-registered", path: "engine/tests/second.test.ts" },
      "audit-succeeded": { kind: "audit-succeeded", audited: states.audit },
      "temporary-index-staged": { kind: "temporary-index-staged", staged: states.stage },
      "staged-set-verified": { kind: "staged-set-verified", verified: states.index },
      "index-installed": { kind: "index-installed", installation: states.prepared, receipt: installedReceipt(states.prepared) },
      "recoverable-effect-failed": { kind: "recoverable-effect-failed", recoveryAttemptId: "attempt.event", effectId: "effect.event", message: "failure" },
      "recovery-receipt-accepted": { kind: "recovery-receipt-accepted", receipt: value(recoveryReceiptFor(blocked, "receipt.blocked")) },
    };
    const allowed: Readonly<Record<RemediationState["state"], readonly RemediationEvent["kind"][]>> = {
      "authority-frozen": ["support-path-registered", "audit-succeeded", "recoverable-effect-failed"],
      "paths-registered": ["support-path-registered", "audit-succeeded", "recoverable-effect-failed"],
      audited: ["temporary-index-staged", "recoverable-effect-failed"],
      "staged-temporary-index": ["staged-set-verified", "recoverable-effect-failed"],
      verified: ["index-installed", "recoverable-effect-failed"],
      "recoverable-blocked": ["recovery-receipt-accepted", "recoverable-effect-failed"],
      done: [],
    };
    const stateValues = [states.start, states.registered, states.auditedState, states.stagedState, states.verifiedState, blocked, states.done];
    const undeclared = stateValues.flatMap((state) => Object.values(events)
      .filter((event) => !allowed[state.state].includes(event.kind))
      .map((event) => ({ state, event })));
    fc.assert(fc.property(fc.constantFrom(...undeclared), ({ state, event }) => {
      const result = reduceRemediation(state, event);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe("invalid-remediation-transition");
    }));
  });

  it("rejects stale and foreign installation receipts", () => {
    const states = lifecycleStates();
    const receipt = installedReceipt(states.prepared);
    const mutations = [
      { ...receipt, effectId: "effect.foreign" },
      { ...receipt, runId: "run.foreign" },
      { ...receipt, indexDigest: digest(444) },
      { ...receipt, witnessDigest: digest(445) },
    ];
    fc.assert(fc.property(fc.constantFrom(...mutations), (mutated) => {
      const result = reduceRemediation(states.verifiedState, {
        kind: "index-installed",
        installation: states.prepared,
        receipt: mutated,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe("index-installation-receipt-mismatch");
    }));
  });

  it("strictly binds blocked recovery-attempt history to its predecessor during JSON replay", () => {
    const firstBlocked = value(reduceRemediation(lifecycleStates().auditedState, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.history-first",
      effectId: "effect.history-first",
      message: "first failure",
    }));
    if (firstBlocked.state !== "recoverable-blocked") throw new Error("expected first blocked state");
    const firstReceipt = value(recoveryReceiptFor(firstBlocked, "receipt.history-first"));
    const recovered = value(reduceRemediation(firstBlocked, {
      kind: "recovery-receipt-accepted",
      receipt: firstReceipt,
    }));
    const secondBlocked = value(reduceRemediation(recovered, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.history-second",
      effectId: "effect.history-second",
      message: "second failure",
    }));
    expect(parseRemediationState(jsonRoundTrip(secondBlocked)).ok).toBe(true);

    const mutations: readonly (readonly string[])[] = [
      ["attempt.history-second"],
      ["attempt.history-second", "attempt.history-first"],
      ["attempt.foreign", "attempt.history-second"],
      ["attempt.history-first", "attempt.history-first", "attempt.history-second"],
    ];
    for (const recoveryAttemptIds of mutations) {
      const mutated = jsonRoundTrip(secondBlocked) as { recoveryAttemptIds: string[] };
      mutated.recoveryAttemptIds = [...recoveryAttemptIds];
      const parsed = parseRemediationState(mutated);
      expect(parsed.ok, recoveryAttemptIds.join(",")).toBe(false);
      if (!parsed.ok) expect(parsed.error.kind).toBe("invalid-remediation-state");
    }
  });

  it("is total for hostile and revoked Proxy states and preserves a bounded parser cause", () => {
    const longCause = `proxy trap ${"x".repeat(1_000)}`;
    const hostileInputs = [
      new Proxy({}, { getPrototypeOf: () => { throw new Error(longCause); } }),
      new Proxy({}, { ownKeys: () => { throw new Error(longCause); } }),
      new Proxy({ state: "audited" }, {
        getOwnPropertyDescriptor: () => { throw new Error(longCause); },
      }),
    ];
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    hostileInputs.push(revoked.proxy);

    for (const raw of hostileInputs) {
      expect(() => parseRemediationState(raw)).not.toThrow();
      const parsed = parseRemediationState(raw);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error.kind).toBe("invalid-remediation-state");
        expect(parsed.error.cause).not.toBeNull();
        expect(parsed.error.cause!.message.length).toBeLessThanOrEqual(256);
      }
    }
  });

  it("is total and cause-preserving for hostile recoverable predecessor parsing", () => {
    const blocked = value(reduceRemediation(lifecycleStates().auditedState, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.hostile-predecessor",
      effectId: "effect.hostile-predecessor",
      message: "failure",
    }));
    const raw = jsonRoundTrip(blocked) as { predecessor: unknown };
    raw.predecessor = new Proxy({}, {
      getOwnPropertyDescriptor: () => { throw new TypeError("predecessor descriptor revoked"); },
    });
    expect(() => parseRemediationState(raw)).not.toThrow();
    const parsed = parseRemediationState(raw);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.field).toBe("predecessor");
      expect(parsed.error.cause).toEqual({
        name: "TypeError",
        message: "predecessor descriptor revoked",
      });
    }

    const nested = jsonRoundTrip(blocked) as { predecessor: { authority: unknown } };
    nested.predecessor.authority = new Proxy({}, {
      ownKeys: () => { throw new TypeError("nested authority keys revoked"); },
    });
    const nestedParsed = parseRemediationState(nested);
    expect(nestedParsed.ok).toBe(false);
    if (!nestedParsed.ok) {
      expect(nestedParsed.error.field).toBe("predecessor.authority");
      expect(nestedParsed.error.cause).toEqual({
        name: "TypeError",
        message: "nested authority keys revoked",
      });
    }
  });

  it("guards hostile outer authority parsing in recoverable and done states", () => {
    const states = lifecycleStates();
    const blocked = value(reduceRemediation(states.auditedState, {
      kind: "recoverable-effect-failed",
      recoveryAttemptId: "attempt.hostile-authority",
      effectId: "effect.hostile-authority",
      message: "failure",
    }));

    for (const variant of [blocked, states.done]) {
      const raw = jsonRoundTrip(variant) as { authority: unknown };
      raw.authority = new Proxy({}, {
        getPrototypeOf: () => { throw new TypeError(`${variant.state} authority revoked`); },
      });
      expect(() => parseRemediationState(raw)).not.toThrow();
      const parsed = parseRemediationState(raw);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error.field).toBe("authority");
        expect(parsed.error.cause).toEqual({
          name: "TypeError",
          message: `${variant.state} authority revoked`,
        });
      }
    }
  });

  it("strict state parser rejects unknown fields and cross-proof replacement", () => {
    const unknown = jsonRoundTrip(lifecycleStates().auditedState) as Record<string, unknown>;
    unknown.extra = true;
    expect(parseRemediationState(unknown).ok).toBe(false);

    const replaced = jsonRoundTrip(lifecycleStates().verifiedState) as { staged: { digest: string } };
    replaced.staged.digest = digest(999);
    expect(parseRemediationState(replaced).ok).toBe(false);
  });

  it("rejects same-run outer authority replacement in a done state", () => {
    const defaultScope = ["src/main.ts", "src/deleted.ts"] as const;
    const replacementScope = ["src/same-run-foreign.ts"] as const;
    const replacementAuthority = value(freezePathAuthority(standaloneInput(replacementScope)));
    const replaced = jsonRoundTrip(lifecycleStates().done) as { authority: unknown };
    replaced.authority = jsonRoundTrip(replacementAuthority);

    const rawInstallation = (replaced as unknown as { installation: { candidateWitness: unknown } }).installation;
    const parsed = parseRemediationStateWithAuthority(
      replaced,
      standalonePublicationResolverForScopes([defaultScope, replacementScope]),
      installableAssessment(),
      parsedCandidate(rawInstallation.candidateWitness),
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.field).toBe("installation");
      expect(parsed.error.message).toContain("exact verified authority");
    }
  });
});

// ---------------------------------------------------------------------------
// Round-33: proofs spliced from a foreign authority, and a hostile LC-2 loader
// ---------------------------------------------------------------------------

/**
 * Every proof fixture above is built from the SAME authority it is then fed to,
 * so the run/digest cross-checks that block a proof spliced in from another
 * remediation were present but never made to fire. These build a genuinely
 * foreign proof — a complete, internally valid one minted under a different
 * reviewed scope, and therefore a different authority digest — and hand it to
 * each transition in turn.
 */
describe("a proof minted under a foreign authority is refused at every transition", () => {
  const FOREIGN_SCOPE = ["src/foreign.ts"] as const;

  /** A parallel, internally consistent lifecycle under a different authority. */
  function foreignLifecycle() {
    const frozen = value(freezePathAuthority(standaloneInput([...FOREIGN_SCOPE])));
    const registered = value(registerSupportPath(frozen, "engine/tests/foreign.test.ts"));
    const foreignPaths = ["engine/tests/foreign.test.ts", "src/foreign.ts"];
    const audit = value(auditRemediationPaths(registered, {
      expectedDirtyPaths: foreignPaths,
      actualDirtyPaths: [
        { path: "engine/tests/foreign.test.ts", change: "added", nodeKind: "file" },
        { path: "src/foreign.ts", change: "modified", nodeKind: "file" },
      ],
      preexistingStagedPaths: [],
      repositoryWitness: repositoryWitness(),
    }));
    const stage = value(stageTemporaryIndex(audit, digest(41), repositoryWitness()));
    const index = value(verifyTemporaryIndex(stage, {
      actualTemporaryIndexStagedPaths: foreignPaths,
      actualIndexDigest: digest(41),
      currentRepositoryWitness: repositoryWitness(),
    }));
    const prepared = value(prepareVerifiedIndexInstallation(index, "effect.install-foreign", repositoryWitness()));
    return { audit, stage, index, prepared };
  }

  it("proves the foreign lifecycle is internally valid, so only its authority differs", () => {
    const foreign = foreignLifecycle();
    expect(foreign.audit.authorityDigest).not.toBe(registeredAuthority().digest);
    expect(foreign.prepared.intent.effectId).toBe("effect.install-foreign");
  });

  it("refuses a foreign audit proof at paths-registered", () => {
    const { registered } = lifecycleStates();
    const rejected = reduceRemediation(registered, { kind: "audit-succeeded", audited: foreignLifecycle().audit });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.error.kind).toBe("remediation-authority-mismatch");
    expect(rejected.error.field).toBe("audited");
  });

  it("refuses a foreign staged-index proof at audited", () => {
    const { auditedState } = lifecycleStates();
    const rejected = reduceRemediation(auditedState, { kind: "temporary-index-staged", staged: foreignLifecycle().stage });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.error.kind).toBe("remediation-authority-mismatch");
    expect(rejected.error.field).toBe("staged");
  });

  it("refuses a foreign verified-index proof at staged-temporary-index", () => {
    const { stagedState } = lifecycleStates();
    const rejected = reduceRemediation(stagedState, { kind: "staged-set-verified", verified: foreignLifecycle().index });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.error.kind).toBe("remediation-authority-mismatch");
    expect(rejected.error.field).toBe("verified");
  });

  it("refuses a foreign installation proof at verified", () => {
    const { verifiedState } = lifecycleStates();
    const foreign = foreignLifecycle();
    const rejected = reduceRemediation(verifiedState, {
      kind: "index-installed",
      installation: foreign.prepared,
      receipt: installedReceipt(foreign.prepared),
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.error.kind).toBe("remediation-authority-mismatch");
    expect(rejected.error.field).toBe("installation");
  });

  it("still accepts each matching proof, so the guards reject authority and not shape", () => {
    const { registered, auditedState, stagedState, verifiedState, audit, stage, index, prepared } = lifecycleStates();
    expect(reduceRemediation(registered, { kind: "audit-succeeded", audited: audit }).ok).toBe(true);
    expect(reduceRemediation(auditedState, { kind: "temporary-index-staged", staged: stage }).ok).toBe(true);
    expect(reduceRemediation(stagedState, { kind: "staged-set-verified", verified: index }).ok).toBe(true);
    expect(reduceRemediation(verifiedState, {
      kind: "index-installed", installation: prepared, receipt: installedReceipt(prepared),
    }).ok).toBe(true);
  });
});

/**
 * The LC-2 publication loader is an imperative-shell seam: it can throw, it can
 * be the wrong kind of value entirely, and it can return an envelope that is not
 * a `DomainResult`. Every existing fixture handed the resolver a well-behaved
 * loader, so the fault arms of that boundary were never taken — even though the
 * module documents this resolver as "the only resolver remediation parsers trust
 * after restart".
 */
describe("a hostile LC-2 publication loader cannot produce an authority", () => {
  const rehydrate = (loader: unknown) => parseRemediationStateWithAuthority(
    jsonRoundTrip(lifecycleStates().start),
    createStandaloneResultPublicationAuthorityResolver(loader as never),
  );

  const errorOf = (result: ReturnType<typeof rehydrate>): string => {
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected the rehydration to fail");
    return typeof result.error === "string" ? result.error : JSON.stringify(result.error);
  };

  it("refuses a loader that throws", () => {
    expect(errorOf(rehydrate(() => { throw new Error("registration store is offline"); })))
      .toContain("threw");
  });

  it("refuses a loader that throws a non-Error value", () => {
    expect(errorOf(rehydrate(() => { throw "offline"; }))).toContain("threw");
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a string", "loader"],
    ["a plain object", {}],
  ])("refuses a loader that is %s rather than a function", (_label, loader) => {
    expect(errorOf(rehydrate(loader))).toMatch(/loader is required|invalid/i);
  });

  it.each([
    ["a bare value", () => 42],
    ["an envelope with neither ok arm", () => ({ value: {} })],
    ["an ok envelope carrying an error", () => ({ ok: true, error: {} })],
    ["a failure envelope with no error", () => ({ ok: false })],
    ["a failure envelope carrying an extra field", () => ({ ok: false, error: { kind: "x", message: "y", extra: 1 } })],
    ["a failure envelope with the wrong error kind", () => ({ ok: false, error: { kind: "some-other-kind", message: "y" } })],
    ["a failure envelope with an empty message", () => ({ ok: false, error: { kind: "standalone-result-publication-authority-unavailable", message: "   " } })],
  ])("refuses a loader returning %s", (_label, loader) => {
    expect(errorOf(rehydrate(loader))).toMatch(/invalid|unavailable/i);
  });

  it("refuses a loader returning a well-shaped envelope wrapping a foreign receipt", () => {
    const foreignReceipt = standaloneFixture(["src/foreign.ts"]).input.publicationReceipt;
    expect(errorOf(rehydrate(() => ({ ok: true, value: foreignReceipt })))).not.toBe("");
  });

  it("accepts the well-behaved loader these cases are varied from", () => {
    const start = lifecycleStates().start;
    expect(parseRemediationStateWithAuthority(jsonRoundTrip(start), standalonePublicationResolver()).ok).toBe(true);
  });
});
