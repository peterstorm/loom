/**
 * The subagent authority guard as the line-reading suites ask it: one protected
 * directory, one registered audit run, the production helper operations, and no
 * filesystem behind a path.
 */
import { LEXICAL_FILESYSTEM, parseInheritedEnvironment, type SubagentAuthorityContext } from "../../src/core/subagent-authority";
import { AUTHORITY_HELPER_OPERATIONS, HARNESS_HOOK_ROUTES } from "../../src/handlers/pre-tool-use/subagent-authority-operations";

/** A path the guard refuses every write to. */
export const PROTECTED = "/protected/dir/x";

export const PROTECTED_DIR_CONTEXT: SubagentAuthorityContext = {
  cwd: "/repo",
  home: "/home/u",
  runs: { kind: "known", directories: ["/audits/run-1"] },
  protectedDirectories: ["/protected/dir"],
  helperOperations: AUTHORITY_HELPER_OPERATIONS,
  hookRoutes: HARNESS_HOOK_ROUTES,
  readOnlyScripts: [],
  typedScripts: [],
  cdSearchPath: [],
  environment: parseInheritedEnvironment({}),
  filesystem: LEXICAL_FILESYSTEM,
};
