/**
 * core/code-pattern-expanders — the patterns a program's code expands itself
 * (loom#418, ADR-0147). What each pattern reaches is the subagent guard's
 * judgment (tests/core/subagent-authority.test.ts); here is which text counts
 * as a pattern, and in which directory it is expanded.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { expandedPatterns as readPatterns } from "../../src/core/code-pattern-expanders";

const expandedPatterns = (code: string): readonly string[] => readPatterns(code).map(({ word }) => word);

describe("each known expanding call yields the pattern it is given", () => {
  it.each<[string, string]>([
    ["Python glob.glob", 'glob.glob("/t*")'],
    ["Python glob.iglob", "glob.iglob('/t*', recursive=True)"],
    ["Python's bare names", 'list(iglob("/t*")) + glob("/t*")'],
    ["a raw or formatted literal", 'glob.glob(rf"/t*")'],
    ["a call spread over lines, past a comment's apostrophe", 'glob.glob(\n  # don\'t recurse\n  "/t*",\n)'],
    ["Path.glob", 'Path(".").glob("/t*")'],
    ["Node fs.glob", 'fs.glob("/t*", (e, m) => m)'],
    ["Node fs.promises.glob", 'for await (const p of fs.promises.glob("/t*")) rm(p)'],
    ["globSync", "globSync(`/t*`)"],
    ["glob.sync", 'glob.sync("/t*")'],
    ["fast-glob", 'fg("/t*")'],
    ["fast-glob's fg.sync, in an array", 'fg.sync(["/t*"])'],
    ["globby", 'await globby("/t*")'],
    ["globbySync", 'globbySync(["/t*"])'],
    ["Ruby Dir.glob", "Dir.glob('/t*') { |p| rm p }"],
    ["Ruby Dir.glob without parentheses", 'Dir.glob "/t*" do |p|\n end'],
    ["Ruby Dir[]", 'Dir["/t*"].each'],
    ["Ruby %w", "Dir[*%w[/t*]]"],
    ["PHP glob", "foreach (glob('/t*') as $p) unlink($p);"],
    ["Perl glob", 'unlink glob("/t*");'],
    ["Perl glob without parentheses", 'unlink glob "/t*";'],
    ["Perl glob over a quoting word", "unlink glob q{/t*};"],
    ["Perl's angle glob", "unlink </t*>;"],
  ])("%s", (_label, code) => {
    expect(expandedPatterns(code)).toEqual(["/t*"]);
  });

  it("yields every pattern of a list, and each word Perl splits one at", () => {
    expect(expandedPatterns('globSync(["/a*", "/b?"])')).toEqual(["/a*", "/b?"]);
    expect(expandedPatterns('glob("/x /t*")')).toEqual(["/x /t*", "/t*"]);
    expect(expandedPatterns("unlink </x* /t*>;")).toEqual(["/x* /t*", "/x*", "/t*"]);
  });
});

describe("a relative pattern is expanded where the code runs and in each directory the code names", () => {
  it.each<[string, string, readonly string[]]>([
    ["no directory named", 'glob.glob("t*")', ["t*"]],
    ["root_dir", 'glob.glob("t*", root_dir="/")', ["t*", "/t*"]],
    ["cwd", 'globSync("t*", { cwd: "/a" })', ["t*", "/a/t*"]],
    ["Ruby's base:", 'Dir.glob("t*", base: "/")', ["t*", "/t*"]],
    ["a joined path", 'glob.glob(os.path.join("/", "t*"))', ["t*", "/t*"]],
    ["a change of directory", 'os.chdir("/")\nglob.glob("t*")', ["t*", "/t*"]],
    ["Perl's chdir", 'chdir "/"; unlink <t*>', ["t*", "/t*"]],
    ["a literal receiver, and only it", 'Path("/").glob("t*")', ["/t*"]],
    ["an empty receiver, which is where the code runs", 'Path("").glob("t*")', ["t*"]],
    ["a receiver held in a name", 'root = Path("/")\nroot.glob("t*")', ["t*", "/t*"]],
  ])("%s", (_label, code, patterns) => {
    expect(expandedPatterns(code)).toEqual(patterns);
  });

  it("names `/` once a call names more directories than it reads", () => {
    const directories = Array.from({ length: 20 }, (_, index) => `"/d${index}"`).join(", ");
    expect(expandedPatterns(`globSync("t*", [${directories}])`)).toEqual(["/t*"]);
  });
});

describe("`**` and rglob reach everything below their directory", () => {
  it.each<[string, string, readonly string[]]>([
    ["`**` with a tail", 'glob.glob("/**/x", recursive=True)', ["/*", "/./x"]],
    ["`**` under a directory", 'glob.glob("src/**/*.ts")', ["src/*", "src/./*.ts"]],
    ["`**` twice", 'glob.glob("a/**/b/**/c")', ["a/*", "a/./b/*", "a/./b/./c"]],
    ["`**` in a brace group", 'fg("/{**,a}/x")', ["/*", "/{.,a}/x"]],
    ["rglob of a literal receiver", 'Path("/").rglob("x")', ["/*"]],
    ["rglob of a name", 'root = Path("src")\nroot.rglob("*.ts")', ["src/*"]],
    ["rglob of the working directory", 'out = Path("o")\nPath().rglob("*.ts")', ["*", "o/*"]],
    ["rglob of an unknown object", 'root.rglob("*.ts")', ["*"]],
  ])("%s", (_label, code, patterns) => {
    expect(expandedPatterns(code)).toEqual(patterns);
  });
});

describe("each pattern says whether its wildcards match a leading dot", () => {
  it.each<[string, string]>([
    ["Path.glob", 'Path("a").glob("*")'],
    ["Path.rglob", 'Path("a").rglob("*")'],
    ["a glob method of an unknown object", 'root.glob("*")'],
    ["a glob method of an expression", '(root / "a").glob("*")'],
    ["include_hidden", 'glob.glob("*", include_hidden=True)'],
    ["dot: true", 'globSync("*", { dot: true })'],
    ["a quoted dot key", "fg.sync('*', {\"dot\": true})"],
    ["File::FNM_DOTMATCH", 'Dir.glob("*", File::FNM_DOTMATCH)'],
    ["FNM_DOTMATCH without parentheses", 'Dir.glob "*", File::FNM_DOTMATCH'],
    ["a computed pattern, by its call", 'p = "*"\nroot.glob(p)'],
    ["more `**` than are read", `glob.glob("${"**/a/".repeat(9)}")`],
  ])("matches: %s", (_label, code) => {
    expect(new Set(readPatterns(code).map(({ leadingDot }) => leadingDot))).toEqual(new Set(["wildcards-match"]));
  });

  it.each<[string, string]>([
    ["Python glob", 'glob.glob("*")'],
    ["a bare glob", 'glob("*")'],
    ["fs.glob", 'fs.glob("*", cb)'],
    ["fs.promises.glob", 'fs.promises.glob("*")'],
    ["a spread call", '[...glob("*")]'],
    ["globSync of any object", 'nodeFs.globSync("*")'],
    ["Dir.glob", 'Dir.glob("*")'],
    ["Dir[]", 'Dir["*"]'],
    ["Perl's angle glob", "unlink <*>;"],
    ["a computed pattern, by its call", 'p = "*"\nglob.glob(p)'],
    ["an option of another call", 'glob.glob("*"); f(dot=1)'],
  ])("does not match: %s", (_label, code) => {
    expect(new Set(readPatterns(code).map(({ leadingDot }) => leadingDot))).toEqual(new Set(["explicit-only"]));
  });
});

describe("a call whose argument is a name may expand any pattern literal of the code", () => {
  it("yields each one, wherever it stands", () => {
    expect(expandedPatterns('pat = "/t*"\nglob.glob(pat)')).toEqual(["/t*"]);
    expect(expandedPatterns("/* don't */ const p = '/t*'; globSync(p)")).toEqual(["/t*"]);
    expect(expandedPatterns('p = "t*"\nglob.glob(p, root_dir="/")')).toEqual(["t*", "/t*"]);
  });

  it("yields no text outside a literal, and no prose or data", () => {
    expect(expandedPatterns("/** doc */ const r = /[^}]*/; globSync(p)")).toEqual([]);
    expect(expandedPatterns('print("/** doc */"); glob.glob(p)')).toEqual([]);
  });

  it("does not look past a call that spells its own pattern", () => {
    expect(expandedPatterns('banner = "/**"\nglob.glob("*.json")')).toEqual(["*.json"]);
  });
});

describe("text that is no pattern of a call", () => {
  it.each<[string, string]>([
    ["an expander's name in a string", 'print("glob.glob"); x = "/t*"'],
    ["an expander's name in a comment", '# see glob\nx = "/t*"'],
    ["another function whose name ends in glob", 'my_glob("/t*")'],
    ["an import", 'import { glob } from "glob"; const x = "/t*"'],
    ["a pattern after a runtime directory", 'glob.glob(d + "/*")'],
    ["the same in Perl and PHP", 'glob($d . "/*")'],
    ["a template that starts with a value", "globSync(`${dir}/*`)"],
    ["a variable in a Perl string", 'glob("$dir/*")'],
    ["a comparison", "if (a < b*c && d > e) x()"],
    ["a generic", "Class<?> c; List<?> d"],
    ["an HTML tag regex", 're.sub(r"</?[a-z]*>", "", s)'],
    ["an escaped HTML tag regex", "s/<\\/?[a-z]*>//g"],
  ])("%s", (_label, code) => {
    expect(expandedPatterns(code)).toEqual([]);
  });
});

/** Text over what a call is spelled with: quotes, brackets, operators, wildcards. */
const NOISE = fc.array(
  fc.constantFrom("/", "*", "?", "[", "]", "(", ")", "{", "}", "'", '"', "`", "\\", "\n", " ", "+", ".", ",", ";", "<", ">", "$", "a", "tmp", "Path"),
  { maxLength: 30 },
).map((parts) => parts.join(""));

const PATTERN = fc.array(fc.constantFrom("a", "b", "/", "*", "?", "."), { minLength: 1, maxLength: 8 })
  .map((parts) => `/${parts.join("")}`)
  .filter((text) => /[*?]/.test(text) && !text.includes("**"));

describe("a call is found whatever stands around it", () => {
  it("every literal wildcard argument is returned, after any text and before any text", () => {
    const calls = fc.constantFrom<((pattern: string) => string)[]>(
      (pattern) => `glob.glob("${pattern}")`,
      (pattern) => `globSync(['${pattern}'])`,
      (pattern) => `Dir["${pattern}"]`,
      (pattern) => `glob "${pattern}"`,
    );
    fc.assert(
      fc.property(NOISE, calls, PATTERN, NOISE, (before, call, pattern, after) => {
        expect(expandedPatterns(`${before}\n${call(pattern)}\n${after}`)).toContain(pattern);
      }),
      { numRuns: 1000 },
    );
  });

  it("reads hostile code in bounded time", () => {
    const hostile = ["glob(", 'glob("a*",', "glob('", "<a ", "Path   ", "q(", "`\\`", "glob   ", '"\\"', "{a,", 'glob("**/a/**/b/**/c");', 'glob("' + "**/", "a.glob("];
    for (const text of hostile) {
      const started = performance.now();
      expandedPatterns(text.repeat(20_000));
      expect(performance.now() - started, JSON.stringify(text)).toBeLessThan(5_000);
    }
  }, 60_000);
});
