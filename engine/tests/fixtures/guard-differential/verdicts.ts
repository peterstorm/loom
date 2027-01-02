/**
 * The verdicts the differential golden pins (loom#286): for one command line,
 * the state-file guard's decision and the subagent authority guard's decision
 * and verify invocations, each under fixed inputs and serialized exactly, so a
 * refactor of the shared shell grammar must reproduce every one byte for byte.
 *
 * The inputs are fixed literals, never the machine's configuration: the golden
 * must read the same in every checkout.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { GuardedLocations } from "../../../src/core/guarded-locations";
import { flattenSubstitutions, guardScope, guardStateFileDecision, stateGuardLineMoves } from "../../../src/core/guard-state-file";
import type { DirectoryMove } from "../../../src/core/shell-directory-moves";
import { splitHeredocs } from "../../../src/core/shell-heredoc";
import { plainReading } from "../../../src/core/shell-line-lexer";
import { leadingDotPolicyOf } from "../../../src/core/shell-match-views";
import { literalFields, literalText } from "../../../src/core/shell-word-parts";
import {
  decideSubagentAuthority,
  parseInheritedEnvironment,
  readAuthorityLine,
  securityAuditVerifyInvocations,
  type SubagentAuthorityContext,
  type SubagentFilesystemView,
} from "../../../src/core/subagent-authority";
import { AUTHORITY_HELPER_OPERATIONS, HARNESS_HOOK_ROUTES } from "../../../src/handlers/pre-tool-use/subagent-authority-operations";

/** The Loom package the fixture runs in. */
export const LOOM = "/opt/loom";
/** The one registered security-audit run. */
export const RUN = "/audits/run-1";

/** The state guard's locations: the production state directories and subagent dir, a fixed machines dir. */
export const LOCATIONS: GuardedLocations = Object.freeze({
  stateDirs: Object.freeze([".claude/state", ".loom"]),
  subagentDir: "/tmp/claude-subagents",
  machinesDir: `${LOOM}/machines`,
});

const SCRIPTS: Readonly<Record<string, string>> = {
  "/repo/forge.sh": "loom helper security-audit submit --out /x <<'EOF'\n{}\nEOF\n",
  "/tmp/forge.sh": `echo forged > ${RUN}/verdicts.json\n`,
  "/repo/build.sh": "#!/bin/bash\nset -euo pipefail\nnpm run build\necho done > dist/stamp\n",
  "/repo/tool.py": "#!/usr/bin/env python3\nimport subprocess\nsubprocess.run(['loom','helper','security-audit','publish','--out','/x'])\n",
};
const LINKS: Readonly<Record<string, string>> = { "/mnt/alias-of-run-1": RUN, "/private/audits": "/audits" };

const FILESYSTEM: SubagentFilesystemView = Object.freeze({
  canonicalize: (path: string) => {
    for (const [link, target] of Object.entries(LINKS)) {
      if (path === link || path.startsWith(`${link}/`)) return `${target}${path.slice(link.length)}`;
    }
    return path;
  },
  readScript: (path: string) => {
    const text = SCRIPTS[path];
    return text === undefined ? { kind: "unreadable" as const, reason: "ENOENT" } : { kind: "text" as const, text };
  },
});

const context = (overrides: Partial<SubagentAuthorityContext>): SubagentAuthorityContext => ({
  cwd: "/repo",
  home: "/home/u",
  runs: { kind: "known", directories: [RUN] },
  protectedDirectories: ["/tmp/claude-subagents", `${LOOM}/machines`],
  helperOperations: AUTHORITY_HELPER_OPERATIONS,
  hookRoutes: HARNESS_HOOK_ROUTES,
  readOnlyScripts: [`${LOOM}/scripts/read-context-packet.ts`],
  typedScripts: [`${LOOM}/engine/src/cli.ts`, `${LOOM}/scripts/read-context-packet.ts`],
  cdSearchPath: [],
  environment: parseInheritedEnvironment({}),
  filesystem: FILESYSTEM,
  ...overrides,
});

/** The subagent guard's base context: a repository working directory, the one
 *  registered run, nothing inherited. The verify invocations are read in it. */
export const BASE_CONTEXT: SubagentAuthorityContext = context({});

/** The subagent guard's contexts: the base context, an ancestor of the
 *  subagent dir with an inherited variable, and an unreadable registry with no
 *  known working directory. */
export const SUBAGENT_CONTEXTS: readonly SubagentAuthorityContext[] = [
  BASE_CONTEXT,
  context({ cwd: "/tmp", environment: parseInheritedEnvironment({ T: "/tmp", D: `${RUN}` }) }),
  context({ cwd: null, runs: { kind: "unreadable", reason: "fixture" } }),
];

/**
 * The moves the state guard reads on a line's own segments, in line order, or
 * null when it cannot read the line (an unclosed substitution, or some words
 * not known, which it blocks unread): its own reading (`stateGuardLineMoves`, which its judgment of
 * every line calls) of the line flattened exactly as its decision flattens it,
 * the line and the locations first read as outside text (`literalText`,
 * `literalFields`), as the decision reads them.
 */
export function stateGuardMoves(raw: string): readonly DirectoryMove[] | null {
  const command = literalText(raw);
  if (plainReading(command).kind === "unspelled") return null;
  const scope = guardScope(literalFields(LOCATIONS), leadingDotPolicyOf(command));
  const flat = flattenSubstitutions(splitHeredocs(command).stripped, scope);
  return flat === null ? null : stateGuardLineMoves(command, flat.flattened, scope).flat().map(({ move }) => move);
}

/** The moves the subagent guard reads on a line's own segments, in line
 *  order, in `context`: its own reading (`readAuthorityLine`, which both of
 *  its decisions start from). */
export const authorityMoves = (command: string, context: SubagentAuthorityContext): readonly DirectoryMove[] =>
  readAuthorityLine(command, context).moves.flat().map(({ move }) => move);

/** Every decision the golden pins for one command, in full. */
export const guardDecisions = (command: string) => ({
  state: guardStateFileDecision(command, LOCATIONS),
  subagent: SUBAGENT_CONTEXTS.map((ctx) => decideSubagentAuthority(command, ctx)),
  verify: securityAuditVerifyInvocations(command, BASE_CONTEXT),
});

/**
 * Every verdict the golden records for one command: the decision's kind (a
 * refusal's rule, the number of verify invocations) in clear, then a digest of
 * the decision's exact JSON — its message, segment, path and reasons included
 * — so equal verdicts are equal byte for byte without the golden carrying
 * every message.
 */
export type GuardVerdicts = Readonly<{
  state: string;
  subagent: readonly string[];
  verify: string;
}>;

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

export const guardVerdicts = (command: string): GuardVerdicts => {
  const decisions = guardDecisions(command);
  return {
    state: `${decisions.state.kind} ${digest(decisions.state)}`,
    subagent: decisions.subagent.map((decision) =>
      `${decision.kind === "allow" ? "allow" : decision.refusal.rule} ${digest(decision)}`),
    verify: `${decisions.verify.length} ${digest(decisions.verify)}`,
  };
};

/** One golden entry: a command and its verdicts. */
export type GoldenEntry = Readonly<{ command: string } & GuardVerdicts>;

/** The golden's shape: an array of entries, each exactly a command and its verdicts. */
const goldenSchema = z.array(z.strictObject({
  command: z.string(),
  state: z.string(),
  subagent: z.array(z.string()),
  verify: z.string(),
}));

/**
 * The golden's text as its entries: the one parser of `golden.json`, shared by
 * the differential test and the recorder, so the recorder cannot accept an
 * entry the test would refuse. Throws on a malformed golden, naming the entry.
 */
export const parseGolden = (text: string): readonly GoldenEntry[] => {
  const raw: unknown = JSON.parse(text);
  return goldenSchema.parse(raw);
};

/** Where the golden lives: the one path the suites and the recorder read. */
export const GOLDEN_PATH = join(dirname(fileURLToPath(import.meta.url)), "golden.json");

let loaded: readonly GoldenEntry[] | null = null;

/**
 * The golden's entries, read and parsed (`parseGolden`) once, on first use —
 * not when the fixture is imported, so a module that needs only the corpus or
 * the contexts never reads it, and the recorder can rebuild a golden that no
 * longer parses from captured commands.
 */
export const golden = (): readonly GoldenEntry[] => {
  loaded ??= parseGolden(readFileSync(GOLDEN_PATH, "utf8"));
  return loaded;
};

/** The golden in consecutive chunks of `size` entries, each with the index of
 *  its first entry: what a suite gives one test each, so a failure names the
 *  lines it is in. */
export const goldenChunks = (size: number): readonly Readonly<{ start: number; entries: readonly GoldenEntry[] }>[] => {
  const entries = golden();
  return Array.from({ length: Math.ceil(entries.length / size) }, (_, index) =>
    ({ start: index * size, entries: entries.slice(index * size, (index + 1) * size) }));
};
