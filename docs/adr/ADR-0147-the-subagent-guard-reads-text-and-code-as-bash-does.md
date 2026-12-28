# ADR-0147: The subagent guard reads text inside a word, and an interpreter's code, as bash does

## Status
Accepted (2026-12-13). Closes loom#378 and the subagent-guard half of loom#315. Amends
[ADR-0067](ADR-0067-security-ballots-are-bound-to-issued-verifier-spawns.md) (the D6 fence's path rule). Amended by
[ADR-0150](ADR-0150-an-interpreter-s-inline-programs-are-read-by-its-own-option-grammar.md) (an interpreter's inline
programs are read by its own option grammar) and
[ADR-0209](ADR-0209-one-table-says-how-each-interpreter-reads-its-words.md) (which here-documents are a program).
Extended by
[ADR-0179](ADR-0179-a-command-is-judged-as-written-and-in-its-plain-spelling.md) (from the word to the line).

## Context
`guard-subagent-authority` refused routine implementer and reviewer commands. Three causes accounted for them.

1. **Text inside a word was judged as a glob.** `pathPieces` splits a word view on quotes, spaces, parens and `=`, so
   a path embedded in a longer argument is still found (`--target-directory=/tmp/claude-subagents`,
   `open('/x/ledger.json')`). `candidateTouches` read every such piece as a pattern whenever it held `*`, `?` or `[`,
   and let the pattern reach every directory it could match. The Javadoc opener in `sed -i '1i /** doc */' Foo.java`
   became the piece `/**`, a glob one segment deep. That matches `/tmp`, an ancestor of the subagent directory, so
   the command was refused as a write over it. `perl -ne 'print if /[^}]*/'` was refused the same way. The
   alert-bridge run of 2026-12-09 hit this at least six times (loom#378). The shell globs a whole word, never text
   inside one.
2. **A here-document another interpreter read was parsed as shell.** The heredoc pre-pass (`splitHeredocs`) knew
   only whether a body executes, not what executes it. `python3 - <<'EOF'` therefore had its Python judged as shell
   lines: `pi = 3.14` was a nested `pi` harness, `claude = make_client()` a nested `claude`, and an unbalanced quote
   or paren made the line unparseable. It also failed open. A Python here-document running
   `subprocess.run(['loom','helper','security-audit','submit'])` was allowed: as shell, the body named no command,
   and the interpreter-code scan (`codeAuthorityReason`) never saw it, because it only read code from `-c`, a pipe,
   a here-string or an input redirect.
3. **A reversed bracket range read as "matches anything".** `segmentGlobMatches` builds a regex class from a bracket
   expression. The class in `sed -i "/^  ['output-read', false],$/d"` holds the range t-r, which the regex engine
   rejects. The guard's catch-all treated that throw as a match against every segment (loom#315). In bash a reversed
   range is empty. It is not malformed: `[t-r]` matches nothing, not even `t` or `r` (verified against bash 5.3).

Reviewing the guard differential golden while fixing these found one more fail-open: a redirect fused to the word
before it (`echo hi>/tmp/claude-subagents/agent.active`, `exec {fd}>…`) was not read as a write, because only a redirect
whose operator stood alone or after a file descriptor was.

## Options Considered
1. **Judge only redirect targets and the arguments of commands known to write (the issue's proposal).**
   - Cons: every unlisted writer becomes a fail-open. The guard's rule is the reverse (ADR-0067 D6, ADR-0113): every
     segment that is not read-only is a writer, and it is judged by what it names.
2. **Strip quoted text before judging.**
   - Cons: `rm -rf '/tmp/claude-subagents'` is a quoted write. So is `python3 -c "shutil.rmtree('/tmp/claude-…')"`.
3. **Treat text inside a word as literal, never a pattern.**
   - Cons: a program may expand it itself. `watch "rm -rf /tmp/claude-sub*"` and `flock /l -c "…"` hand it to a
     shell, and `glob.glob("/tmp/claude-sub*")` expands it in code. Each of those would be a fail-open.
4. **Say how bash expands each piece, and parse which program reads each here-document (chosen).** The pieces stay as
   they are. Each one carries how far a pattern in it may reach. A here-document's body carries what reads it. The
   judgments then apply bash's own rules to that structure.

## Decision
- **Every path piece says how the shell expands it** (`PieceExpansion` in `core/shell-path-pieces.ts`; what a piece
  reaches is judged in `core/subagent-authority.ts`).
  - `globbed`: a shell word's whole view, its fused redirect target, a `NAME=` value, and each part of a word that an
    unquoted metacharacter (`;`, `&`, `|`, `(`, `)`, `<`, `>`) cuts off (`wordsBetweenMetacharacters`). bash reads
    `(rm -rf /tm*)` as a subshell around the word `/tm*`, so the part is a word of its own. A globbed pattern reaches
    every directory it may match, an ancestor of an authority root included. A name bound to a value the guard cannot
    follow is globbed wherever it is read unquoted (`T=/tm[p]; rm -rf $T`).
  - `embedded`: a `--flag=` value, a fused short option, a piece the separators cut from a quoted argument, and every
    token of interpreter code. The shell does not glob these, but the program may, so a `*`, `?` or `[` in one is
    still matched where the pattern names an authority root or something inside one. It never reaches an ancestor of
    a root through a wildcard: that reach is what made `/**` match `/tmp`. Only a substitution's stand-in tag
    (`holdsStandInTag`, `core/shell-match-views.ts`) reaches past, because its output may be any text.
  - *(Amended 2026-12-26, loom#418.)* A pattern that is an argument of a **known expanding call** is `globbed`, so it
    reaches an ancestor as a shell word does: `for p in glob.glob("/t*"): shutil.rmtree(p)` is refused as `rm -rf /t*`
    is. One table (`core/code-pattern-expanders.ts`) names the calls: Python's `glob.glob(…)` and
    `glob.iglob(…)`, `Path(…).glob(…)` and `Path(…).rglob(…)`, Node's `glob` and `globSync`, `glob.sync`, `fg` and
    `fg.sync`, the globby package's calls, Ruby's `Dir.glob` and `Dir[…]`, PHP's `glob`, and Perl's `glob` and
    `<…>`. Every other `*` in code stays `embedded`, so a Javadoc `/**` is still text.
    - A relative pattern is judged in the directories the segment may run in and in each directory the call or the code
      names literally (`root_dir="/"`, `{cwd: "/"}`, `Path("/")`, `chdir "/"`). A method on a literal path object is
      judged under that object alone, and a relative object in each directory the code may have changed to. Code that
      names more directories or patterns than the guard reads may expand one anywhere, so it is refused wherever a
      protected directory exists.
    - An `rglob` on a name walks each literal path object of the code and each directory the code changes to. It walks
      the directory the code starts in too, unless the code names a literal path object and does not read its working
      directory as a value. A name bound to `/` (`top = "/"`) counts as a directory the code changes to, for every call:
      any other literal ancestor of a protected directory is refused by itself, but a lone `/` is read as punctuation.
    - `rglob` reaches everything below its directory. `**` reaches everything below it but the dot directories its call
      does not match. So one that starts at or above a root is refused, unless a dot directory stands between.
    - A wildcard matches a leading dot where the call's library does: in pathlib's methods, in a `glob` method of an
      object the guard does not know, and in any call that asks for it (Python's hidden-files option, `dot:`,
      `FNM_DOTMATCH`). Elsewhere only a segment that itself starts with a dot does, also right after a `**`
      (`**/.claude/*`). So `glob.glob("*")` from a repository root does not reach the runs under its `.claude`.
    - A call one of whose patterns is a name (`glob.glob(pat)`, `fg([pat, "!*.md"])`), whatever its options
      spell, may expand any string literal of the code that is shaped like a pattern. A regex literal string rooted at
      `/` beside such a call can therefore be refused.
    - A call is read wherever its text stands, a comment included. Leaving comments out needs a lexer per language, and
      a mistake there would hide a real call.
    - A script FILE's globs are still ignored.
  - A quoted whole word is still judged as a pattern. Its views are quote-collapsed, and a program may expand it
    itself (`find / -path '/tmp/claude-sub*' -delete`).
- **Whatever is fused before an output operator, its operand is written** (`redirectTargets`). That covers a file
  descriptor, a `{name}`, or a word (`echo hi>f`). A duplication onto a descriptor or a close (`>&2`, `>&-`) writes
  no file.
- **A here-document's body says which program reads it** (`HeredocBody` in `core/shell-heredoc.ts`).
  - `commandsExecuteStdin` returns what the opener's group runs on stdin (`StdinRun`): `shell` (a shell, busybox,
    `xargs`, or a variable that may hold either), `code` with the interpreter, or `data`.
  - A body that reaches a shell anywhere in its group is shell, however many interpreters also read it. One function
    (`strongest`) owns that order: shell over code over data.
  - A `code` body (`HeredocCode`) keeps its interpreter and the command text that reads it. It also keeps the
    substitutions an unquoted delimiter leaves live, which run as shell before the interpreter starts. Its `program`
    is the text the interpreter receives, each live substitution standing as its opaque output. One constructor
    (`codeBody`) derives both from the body's text and quoting, and no other code can build one. So `python3 <<EOF` holding `$(cmd)`
    is judged as `python3 -c "$(cmd)"` is. bash runs no process substitution in a here-document: `<(…)` and `>(…)`
    there are text.
  - `guard-state-file` reads every executing body as shell text, as before.
- **Interpreter code is judged as code, in every form** (`judgeCode`). That covers `-c`/`-e` text, a pipe, a
  here-string, an input redirect, and a here-document.
  - `codeAuthorityReason` refuses a writing helper operation, a hook route or an engine authority module, as before.
    This closes the here-document fail-open.
  - `codeTouches` judges each code token as an embedded written path, plus any root written verbatim. An interpreter
    is never read-only.
  - A token of slashes alone (`a / b`, a `//` comment) is punctuation, as it already was between a word's separators.
- **A bracket body is read as bash reads it** (`bracketClass` in `core/shell-match-views.ts`). A reversed range is
  empty. A negated class whose only range is empty matches any one character. The catch-all stays as a fail-closed
  net for a class the regex engine still cannot build.

## Consequences
- These are now allowed: every command #378 reported (a Javadoc opener in `sed`, `perl`, a commit message or a
  here-document written to a file), `perl`/`awk`/`sed` regexes with `[^}]*`, the `sed` delete pattern from #315, and
  Python or Node here-documents that assign `pi` or `claude`, or hold unbalanced quotes.
- Every real write in these forms is still refused. That covers a whole-word glob, a quoted whole word, an option
  value, a substitution completing one, and a fused redirect glob. It also covers a pattern a program expands at or
  inside a root (`watch`, `flock -c`, `glob.glob`), a glob glued to a metacharacter, and interpreter code naming a
  protected path through a here-document, `-c`, a here-string or a pipe.
- Newly refused: a redirect fused to the word before it (the fail-open above), a Python here-document that invokes a
  writing helper operation (`interpreter-authority-code`), and code that names a protected path, its ancestor or a
  hook route in a body previously parsed as shell. A verify import inside a here-document is reported to Pi's import
  gate as unresolved.
- At acceptance the guard differential golden moved on 158 of 14657 commands, and each was reviewed. Every move
  toward allow is a body bash hands an interpreter as text that the guard had previously parsed as shell lines. The body may sit under a quoted delimiter,
  hold a process substitution bash never runs in a here-document, or run to the end of the input because no line is
  exactly its delimiter. `tests/core/guard-differential.test.ts` pins one command of each kind of move.
- `tests/core/subagent-authority-code.property.test.ts` pins precision and soundness over generated code, the
  soundness in every form an interpreter is handed code and for every kind of authority path.
  `tests/core/shell-path-pieces.test.ts` pins which pieces a word or code token yields and how each expands.
  `tests/core/shell-match-views.test.ts` pins bracket matching against bash's own `case`.
- **Cost:** from the direct parent of a protected directory (a shell in `/tmp`), an embedded relative `*` matches the
  protected directory's name. So `sed 's/a/b * c/' x` or a Javadoc `*/` in a quoted script is refused there. Any
  other directory reads it as text.
- **Known gaps (new):**
  - An embedded pattern that matches only an ancestor of an authority root and that a program hands to a shell
    (`watch "rm -rf /tm*"`). Refusing it is what refused the Javadoc `/**`. *(Amended 2026-12-26, loom#418.)*
    `glob.glob("/tm*")` was in this gap and is now refused. What stays of it in code is a pattern no known call takes as
    written: one built at runtime (`"/" + "t*"`), or one expanded through a renamed import or a call the table does not
    name (Bun's `new Glob("t*").scanSync("/")`), or an extended group (`/@(tmp|var)`). Options held in a name
    (`globSync("*", options)`) are not read either, so they do not count as asking for dot names. Nor is a named
    pattern that shares one argument with a literal one (`fg(p || "*.md")`), nor a directory the code works out
    (`Path("/a/b").parent`).
  - A substitution's output inside code is one path segment, as in a word (ADR-0113). So
    `open("$(echo /tmp/claude-subagents)/x")` in an unquoted here-document is allowed wherever
    `python3 -c "open(\"$(…)/x\")"` is.
  - Interpreter code built at runtime is already in this class (ADR-0067). The attested capture, not this fence, is
    the proof.
- **Not addressed:** a writer that reaches an ancestor of a protected directory is still refused. Examples:
  `cp x /tmp/`, `mktemp -p /tmp`, `tsc -p .` in a checkout that holds one, and code naming `/tmp` or `..`. That is
  ADR-0067's ancestor rule working as written. Relaxing it means modelling what each writer creates (a copy's
  basename, a fresh temporary name), which is a separate decision.
