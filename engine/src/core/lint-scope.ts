/** Which files a Task answers for with its Changed-File Lint (ADR-0164). Pure. */
import { isDistillTask } from "./distill-task";
import { scopeCovers } from "./path-coverage";

type ScopedTask = Readonly<{ id: string; agent: string; wave: number; file_list?: readonly string[]; files_modified?: readonly string[] }>;

/**
 * What the Task declares and what its earlier attempts changed. A rescope may
 * have taken a changed file out of its declaration, and the Wave Gate still
 * reads it. When another Task of the same Wave declares that file now, that
 * Task answers for it: it may be writing it at this moment. The Distill Task
 * is no such Task. It declares every implementation file of its Wave, runs
 * after the others, and answers only for what it changes itself.
 */
export function lintScopeOf(task: ScopedTask, tasks: readonly ScopedTask[]): readonly string[] {
  const declared = task.file_list ?? [];
  const others = tasks.filter((other) => other.id !== task.id && other.wave === task.wave && !isDistillTask(other))
    .flatMap(({ file_list }) => file_list ?? []);
  const kept = (task.files_modified ?? []).filter((path) => scopeCovers(declared, path) || !scopeCovers(others, path));
  return [...new Set([...declared, ...kept])];
}
