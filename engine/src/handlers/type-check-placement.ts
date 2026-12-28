/**
 * Which TypeScript projects compile a change (ADR-0162). Each changed file is
 * placed in the first project that really holds it: the nearest tsconfig.json
 * above it, the configs that one references, then the same one directory
 * further up, and last the config at the runner's cwd, whose `include` may
 * reach outside its own directory. `tsc` itself says what a config holds.
 *
 * A file no program can be asked about (a deleted module) and a changed
 * tsconfig are placed by position: every project the nearest config leads to.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ChangeScope } from "../core/change-gate";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { typeCheckProgramOf, type TypeCheckProgram } from "../core/type-check-program";
import { describeCause } from "../utils/describe-cause";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { askTsc, compilerAbove, type TypeCheckProject } from "./type-diagnostics-runner";

export type TypeCheckPlacement = Readonly<{
  /** The projects to compile, in the order they were reached. */
  projects: readonly TypeCheckProject[];
  /** Changed files a tsconfig.json sits above and no project compiles. */
  uncompiled: readonly string[];
  /** Changed files no tsconfig.json governs. */
  ungoverned: readonly string[];
}>;

type LoadedProject = Readonly<{ project: TypeCheckProject; program: TypeCheckProgram }>;
type Load = (tsconfig: string) => Promise<DomainResult<LoadedProject, string>>;

async function loadProject(tsconfig: string): Promise<DomainResult<LoadedProject, string>> {
  const projectDir = dirname(tsconfig);
  const tscPath = compilerAbove(projectDir);
  if (tscPath === null) return failure(`no node_modules/typescript installed for ${projectDir}`);
  const project: TypeCheckProject = { tsconfig, projectDir, tscPath };
  try {
    const [listing, shown] = await Promise.all([askTsc(project, "--listFilesOnly"), askTsc(project, "--showConfig")]);
    const config: unknown = JSON.parse(shown);
    const program = typeCheckProgramOf(listing, config);
    return program.ok ? success({ project, program: program.value }) : failure(`${tsconfig}: ${program.error}`);
  } catch (cause) {
    return failure(`tsc could not say what ${tsconfig} compiles: ${describeCause(cause)}`);
  }
}

/** Each config is asked once, however many files it is a candidate for. */
function memoized(load: Load): Load {
  const loaded = new Map<string, ReturnType<Load>>();
  return (tsconfig) => {
    const known = loaded.get(tsconfig);
    if (known !== undefined) return known;
    const asked = load(tsconfig);
    loaded.set(tsconfig, asked);
    return asked;
  };
}

/** Each tsconfig.json above `file`, up to the repository root, nearest first. */
function configsAbove(root: CanonicalRepositoryRoot, file: string): readonly string[] {
  const configs: string[] = [];
  for (let directory = dirname(join(root, file)); ; directory = dirname(directory)) {
    configs.push(join(directory, "tsconfig.json"));
    if (directory === root) return configs.filter((path) => existsSync(path));
  }
}

/** The configs `loaded` references, as absolute paths. */
const referencedConfigs = ({ project, program }: LoadedProject): readonly string[] =>
  program.references.map((path) => resolve(project.projectDir, path.endsWith(".json") ? path : join(path, "tsconfig.json")));

/** `config` and every project it references, directly or through another, nearest first. */
async function* referenceClosure(config: string, load: Load): AsyncGenerator<DomainResult<LoadedProject, string>> {
  const queue = [config];
  for (const tsconfig of queue) {
    const loaded = await load(tsconfig);
    yield loaded;
    if (loaded.ok) queue.push(...referencedConfigs(loaded.value).filter((reference) => !queue.includes(reference)));
  }
}

/** The projects that answer for the change, or why one of its configs could not be read. */
export async function placeTypeCheck(root: CanonicalRepositoryRoot, scope: ChangeScope): Promise<DomainResult<TypeCheckPlacement, string>> {
  const load = memoized(loadProject);
  const atRunner = scope.runner.kind === "declared" ? [join(root, scope.runner.runners.affectedRunner.cwd, "tsconfig.json")].filter((path) => existsSync(path)) : [];
  const projects = new Map<string, TypeCheckProject>();
  const uncompiled: string[] = [];
  const ungoverned: string[] = [];

  /** Add the first project that holds `file`; false when none does. */
  const place = async (file: string, configs: readonly string[]): Promise<DomainResult<boolean, string>> => {
    for (const config of configs) {
      for await (const loaded of referenceClosure(config, load)) {
        if (!loaded.ok) return loaded;
        const { project, program } = loaded.value;
        if (!program.files.has(join(root, file))) continue;
        projects.set(project.tsconfig, project);
        return success(true);
      }
    }
    return success(false);
  };

  for (const file of scope.compiled) {
    const above = configsAbove(root, file);
    const placed = await place(file, [...above, ...atRunner]);
    if (!placed.ok) return placed;
    if (!placed.value) (above.length === 0 ? ungoverned : uncompiled).push(file);
  }
  for (const path of scope.unplaced) {
    const [nearest] = [...configsAbove(root, path), ...atRunner];
    if (nearest === undefined) {
      ungoverned.push(path);
      continue;
    }
    for await (const loaded of referenceClosure(nearest, load)) {
      if (!loaded.ok) return loaded;
      if (loaded.value.program.files.size > 0) projects.set(loaded.value.project.tsconfig, loaded.value.project);
    }
  }
  return success({ projects: [...projects.values()], uncompiled, ungoverned });
}
