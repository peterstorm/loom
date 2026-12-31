/**
 * core/subagent-authority (#378, #315) — text the shell never globs, and code
 * it never runs as shell. Two properties over generated interpreter code and
 * embedded word pieces:
 *
 *  - PRECISION. Code naming no authority path, and no ancestor of one, is
 *    never refused — whatever `*`, `?`, `[`, `^`, `}` and words like `pi` or
 *    `claude` it holds. Such code is read as code (a here-document another
 *    interpreter reads) or as a piece embedded in a longer word (a `--flag=`
 *    value), where the shell does no pathname expansion, so none of those
 *    characters is a wildcard and no word is a command.
 *  - SOUNDNESS. Adding one write onto an authority path to that same code
 *    always refuses it, wherever in the code it lands, in every form an
 *    interpreter is handed code (a quoted or unquoted here-document, an
 *    inline program, a here-string, a pipe), and whichever path it names (a
 *    protected directory or what is inside one, a run's authority entry, a
 *    pattern naming a root or reaching inside one): precision never costs a
 *    real write.
 *
 * Precision over the remaining forms is the example tests' job
 * (tests/core/subagent-authority.test.ts).
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { SECURITY_AUDIT_AUTHORITY_ENTRIES } from "../../src/core/audit-run-authority";
import { LEXICAL_FILESYSTEM, decideSubagentAuthority, parseInheritedEnvironment, type SubagentAuthorityContext } from "../../src/core/subagent-authority";
import { AUTHORITY_HELPER_OPERATIONS, HARNESS_HOOK_ROUTES } from "../../src/handlers/pre-tool-use/subagent-authority-operations";

const PROTECTED = "/tmp/claude-subagents";
const MACHINES = "/opt/loom/machines";
const RUN = "/audits/run-1";

const CONTEXT: SubagentAuthorityContext = {
  cwd: "/repo",
  home: "/home/u",
  runs: { kind: "known", directories: [RUN] },
  protectedDirectories: [PROTECTED, MACHINES],
  helperOperations: AUTHORITY_HELPER_OPERATIONS,
  hookRoutes: HARNESS_HOOK_ROUTES,
  readOnlyScripts: [],
  typedScripts: [],
  cdSearchPath: [],
  environment: parseInheritedEnvironment({}),
  filesystem: LEXICAL_FILESYSTEM,
};

const verdict = (command: string): string => {
  const decision = decideSubagentAuthority(command, CONTEXT);
  return decision.kind === "allow" ? "allow" : decision.refusal.rule;
};

/**
 * A rooted pattern may reach an authority path: two wildcard segments under
 * the root match `/tmp/claude-subagents` itself, and the guard refuses that
 * as it refuses `/tmp/claude-sub*` (the soundness property's own targets).
 * Whether one does depends on its characters, so no generator draws one as
 * benign; the example tests below pin which ones the guard refuses and which
 * it allows (loom#409).
 */
const isRootedPattern = (text: string): boolean => text.startsWith("/") && /[*?[]/.test(text);

/**
 * One token of benign code. Its characters spell no directory above a
 * protected one (`/`, `/tmp`, `/opt`, `/audits`, `..`), no authority entry and
 * no expansion (`$`, backtick, `~`): what it may hold is glob punctuation,
 * slashes, and words a shell would read as commands.
 *
 * A rooted token holds no wildcard (`isRootedPattern`). Relative patterns
 * stay: the working directory holds no authority path.
 */
const TOKEN = fc.oneof(
  fc.constantFrom("pi", "claude", "rm", "-rf", "print", "x", "=", "3.14", "make_client()", "doc", "Javadoc"),
  fc.array(fc.constantFrom("/", "*", "?", "[", "]", "^", "}", "{", "a", "b", "c"), { minLength: 1, maxLength: 8 })
    .map((characters) => characters.join(""))
    .filter((token) => !isRootedPattern(token)),
);

/** Benign code: tokens on lines, separated as code separates them. */
const CODE = fc.array(
  fc.array(TOKEN, { minLength: 1, maxLength: 6 }).map((tokens) => tokens.join(" ")),
  { minLength: 1, maxLength: 5 },
).map((lines) => lines.join("\n"));

/** `code` as a quoted here-document `interpreter` reads as its program. No
 *  generated line is `EOF`, so the body ends where it is meant to. */
const heredocReading = (interpreter: string, code: string): string => `${interpreter} - <<'EOF'\n${code}\nEOF`;

/** Each interpreter, with the flag that takes its program inline. */
const INLINE_FLAG: Readonly<Record<string, string>> = { python3: "-c", node: "-e", perl: "-e", ruby: "-e" };

const INTERPRETERS = fc.constantFrom(...Object.keys(INLINE_FLAG));

/** Every form a command hands `interpreter` the code it runs. Generated code
 *  holds no `"`, `$`, backtick or backslash, so double quotes keep it whole. */
const DELIVERIES: readonly ((interpreter: string, code: string) => string)[] = [
  heredocReading,
  (interpreter, code) => `${interpreter} <<EOF\n${code}\nEOF`,
  (interpreter, code) => `${interpreter} ${INLINE_FLAG[interpreter]} "${code}"`,
  (interpreter, code) => `${interpreter} <<< "${code}"`,
  (interpreter, code) => `printf '%s' "${code}" | ${interpreter}`,
];

/** A path a write may name that the guard must refuse: each protected
 *  directory and what is inside one, each authority entry of a run, and a
 *  pattern naming a root or reaching inside one. */
const AUTHORITY_TARGET = fc.oneof(
  fc.constantFrom(PROTECTED, `${PROTECTED}/agent.active`, MACHINES, `${MACHINES}/x.json`),
  fc.constantFrom(...SECURITY_AUDIT_AUTHORITY_ENTRIES).map((entry) => `${RUN}/${entry}`),
  fc.constantFrom("/tmp/claude-sub*", "/*/*", `${PROTECTED}/*`, "/opt/loom/mach*/x", `${RUN}/*`),
);

describe("code an interpreter reads, and text inside a word, are never globbed (#378, #315)", () => {
  it("benign code in a here-document another interpreter reads is never refused", () => {
    fc.assert(
      fc.property(INTERPRETERS, CODE, (interpreter, code) => {
        expect(verdict(heredocReading(interpreter, code))).toBe("allow");
      }),
      { numRuns: 400 },
    );
  });

  it("a benign piece embedded after `=` in a word is never refused", () => {
    // A piece without a quote, `=` or space stays one embedded piece of the
    // word. A value of slashes alone names the root, which holds every
    // protected directory: that is a real reach, not a pattern. A rooted
    // pattern may reach one too (`isRootedPattern`).
    const piece = fc.array(fc.constantFrom("/", "*", "?", "[", "]", "^", "}", "a", "b"), { minLength: 1, maxLength: 10 })
      .map((characters) => characters.join(""))
      .filter((text) => !/^\/+$/.test(text) && !isRootedPattern(text));
    fc.assert(
      fc.property(piece, (text) => {
        expect(verdict(`tool --pattern='${text}' src/a.ts`)).toBe("allow");
      }),
      { numRuns: 400 },
    );
  });

  /** Each form a rooted pattern reaches a write in: a piece embedded after `=`, and a bare or quoted argument. */
  const ROOTED_FORMS: readonly (readonly [string, (text: string) => string])[] = [
    ["embedded after `=`", (text) => `tool --pattern='${text}' src/a.ts`],
    ["a bare rm argument", (text) => `rm -rf ${text}`],
    ["a quoted rm argument", (text) => `rm -rf '${text}'`],
  ];
  const ROOTED_PATTERNS = [
    ["/*/*", "authority-path-write"],
    ["/???/*", "authority-path-write"],
    ["/[t]mp/*", "authority-path-write"],
    ["/?/*", "allow"],
    ["/[a]/*", "allow"],
  ] as const;

  it.each(ROOTED_FORMS.flatMap(([form, command]) => ROOTED_PATTERNS.map(([text, rule]) => [text, form, command(text), rule] as const)))(
    "a rooted pattern %s as %s is refused exactly when it can match an authority path (loom#409)",
    (_text, _form, command, rule) => {
      expect(verdict(command)).toBe(rule);
    },
  );

  it("the same code with a write onto an authority path added anywhere is always refused, in every form", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...DELIVERIES),
        INTERPRETERS,
        AUTHORITY_TARGET,
        CODE,
        CODE,
        (deliver, interpreter, target, before, after) => {
          const code = `${before}\nshutil.rmtree('${target}')\n${after}`;
          expect(verdict(deliver(interpreter, code))).toBe("authority-path-write");
        },
      ),
      { numRuns: 800 },
    );
  });
});
