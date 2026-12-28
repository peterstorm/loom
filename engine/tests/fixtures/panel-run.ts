/** One architecture panel run on disk, as the interview and the designers leave it before its judges. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { candidateFilename, parseInterviewDigest } from "../../src/core/panel-contract";
import type { PanelJudgingStart } from "../../src/core/panel-judging";
import { canonicalTempDir } from "./canonical-temp-dir";
import { committedRepository } from "./git-repository";

const PANEL_DIGEST = [
  "**Primary axis:** simplicity",
  "**Testability bar:** pure functional core",
  "**Sensitive boundaries:** none",
  "**Codebase maturity:** brownfield",
  "**Codebase constraints:** follow engine core/shell split",
  "**Error-handling philosophy:** Either/Result end-to-end",
  "**Concurrency & state:** stateless and synchronous",
  "**Data & persistence:** reuse existing files",
  "**Tech preferences:** TypeScript",
  "**Observability:** structured errors",
  "**Backwards compatibility:** preserve current commands",
  "**Deployment:** no change",
  "**Out-of-scope:** executable orchestration rewrite",
  "**Executable-model signal:** none",
].join("\n");

export const PANEL_CRITERIA = ["simplicity", "pure functional core", "codebase fit + effort"] as const;
const LENSES = ["simplicity-first", "type-driven-fp"] as const;
export const PANEL_CANDIDATES = LENSES.map(candidateFilename);

/** The panel run's directory, named from the project: its `run-1`. */
export const PANEL_RUN = ".claude/specs/2026-12-28-panel/panel-runs/run-1";

export type PanelRunFixture = Readonly<{
  /** The panel run's absolute directory. */
  directory: string;
  input: PanelJudgingStart;
  runsRoot: string;
  run: string;
}>;

/** Write the run below `project`, a git repository of one commit that the run is not part of. */
export function writePanelRun(project: string): PanelRunFixture {
  committedRepository(project, { "README.md": "# Project\n" });
  const directory = join(project, PANEL_RUN);
  for (const child of ["candidates", "verdicts", "judge-runs"]) mkdirSync(join(directory, child), { recursive: true });
  const digest = parseInterviewDigest(PANEL_DIGEST);
  if (!digest.ok) throw new Error("the fixture interview digest must parse");
  writeFileSync(join(directory, "interview.md"), PANEL_DIGEST);
  writeFileSync(join(directory, "interview.json"), JSON.stringify(digest.value));
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({
    run_id: "run-1", interview_file: `${PANEL_RUN}/interview.md`, interview_json: `${PANEL_RUN}/interview.json`,
    candidates: LENSES.map((lens) => ({ lens, path: `${PANEL_RUN}/candidates/${candidateFilename(lens)}`, filename: candidateFilename(lens) })),
  }));
  for (const lens of LENSES) {
    writeFileSync(join(directory, "candidates", candidateFilename(lens)), `# Candidate: ${lens}\n\nAdds src/not-yet-written.ts:1.\n`);
  }
  return { directory, input: { schemaVersion: 1, manifest: `${PANEL_RUN}/manifest.json`, designers: LENSES.length },
    runsRoot: join(directory, "judge-runs"), run: "run-1" };
}

export type PanelProject = Readonly<{ project: string; panel: PanelRunFixture; close: () => void }>;

/** A new project holding the panel run, made the working directory until it is closed. */
export function openPanelProject(): PanelProject {
  const home = process.cwd();
  const project = canonicalTempDir("loom-panel-judging-");
  const panel = writePanelRun(project);
  process.chdir(project);
  return { project, panel, close: () => { process.chdir(home); rmSync(project, { recursive: true, force: true }); } };
}

/** The panel's `n`th verdict file, as `aggregate` finds it. */
export const verdictFile = (panel: PanelRunFixture, n: number): unknown =>
  JSON.parse(readFileSync(join(panel.directory, "verdicts", `verdict-${n}.json`), "utf8"));

/** A whole verdict on `criterion`, best candidate first. */
export const judgeVerdict = (criterion: string, candidates: readonly string[] = PANEL_CANDIDATES) => ({
  criterion,
  rankings: candidates.map((candidate, index) => ({
    candidate, score: 9 - index, fatal_flaw: index === 0 ? null : "leaks {state}", strongest_idea: "one pure boundary",
  })),
});
