/**
 * One child of a Pi `subagent` batch, as the installed launcher addresses it:
 * the batch's mode and the child's position in it. The position is the
 * child's result index in the batch's `tool_result`.
 *
 * Pure.
 */

export type PiSubagentLaunchSlot =
  | Readonly<{ kind: "single"; index: 0 }>
  | Readonly<{ kind: "parallel"; index: number }>
  | Readonly<{ kind: "chain"; index: number }>;

export const sameLaunchSlot = (left: PiSubagentLaunchSlot, right: PiSubagentLaunchSlot): boolean =>
  left.kind === right.kind && left.index === right.index;
