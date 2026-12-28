/**
 * A Java project with a Bun-tested `scripts/` directory, the repository of
 * loom#322: Maven is the primary toolchain, `scripts` the second one.
 */

import { freezeVerificationManifest, type FrozenVerificationManifest } from "../../src/core/verification-manifest";

const REPORTS = ".loom/completion-reports";

export const runnerWriting = (executable: string, report: string, cwd = ".") => ({
  executable, args: ["test", "{files}"], cwd, timeoutMs: 60_000, report: { kind: "required-file", path: `${REPORTS}/${report}` },
});

export const MAVEN = runnerWriting("mvn", "maven.xml");
export const BUN = runnerWriting("bun", "bun.xml");
export const SCRIPTS = { directory: "scripts", testFileSuffixes: [".test.ts"], affectedRunner: BUN };

export const mixedSource = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  schemaVersion: 2,
  kind: "loom-verification-manifest",
  checks: [],
  affectedRunner: MAVEN,
  testFileSuffixes: ["Test.java"],
  toolchains: [SCRIPTS],
  ...overrides,
});

export const freezeSource = (source: unknown) => freezeVerificationManifest(new TextEncoder().encode(JSON.stringify(source)));

export function mixedManifest(overrides: Readonly<Record<string, unknown>> = {}): FrozenVerificationManifest {
  const frozen = freezeSource(mixedSource(overrides));
  if (!frozen.ok) throw new Error(frozen.error.errors.join("; "));
  return frozen.value;
}
