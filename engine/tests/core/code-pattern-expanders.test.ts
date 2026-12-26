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

const policiesOf = (code: string): ReadonlySet<string> => new Set(readPatterns(code).map(({ leadingDot }) => leadingDot));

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
    ["fast-glob by its full name", 'fastGlob("/t*")'],
    ["fastGlob.sync", 'fastGlob.sync("/t*")'],
    ["globby", 'await globby("/t*")'],
    ["globbySync", 'globbySync(["/t*"])'],
    ["Ruby Dir.glob", "Dir.glob('/t*') { |p| rm p }"],
    ["Ruby Dir.glob without parentheses", 'Dir.glob "/t*" do |p|\n end'],
    ["Ruby Dir[]", 'Dir["/t*"].each'],
    ["Ruby Dir::glob", 'Dir::glob("/t*")'],
    ["Ruby %w", "Dir[*%w[/t*]]"],
    ["PHP glob", "foreach (glob('/t*') as $p) unlink($p);"],
    ["Perl glob", 'unlink glob("/t*");'],
    ["Perl bsd_glob", 'unlink bsd_glob("/t*");'],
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

  it.each<[string, string, readonly string[]]>([
    ["a brace range", 'globSync("/{s..u}mp")', ["/{s..u}mp"]],
    ["an escaped quote", 'glob.glob("/a\\"b*")', ['/a\\"b*']],
    ["an escaped quote outside any literal, as in a regex", 'fg(names.filter((n) => /\\"/.test(n)), "/t*")', ["/t*"]],
    ["a template over several lines", "globSync(`\n/t*\n`)", ["\n/t*\n", "/t*"]],
    ["an apostrophe in a comment, and a later one", "glob.glob( # don't\n  \"/t*\")\nprint('x')", ["/t*"]],
    ["one side of a condition whose other side is computed", 'glob.glob(d + x if y else "/t*")', ["/t*"]],
  ])("reads %s", (_label, code, patterns) => {
    expect(expandedPatterns(code)).toEqual(patterns);
  });
});

describe("a relative pattern is expanded where the code runs and in each directory the code names", () => {
  it.each<[string, string, readonly string[]]>([
    ["no directory named", 'glob.glob("t*")', ["t*"]],
    ["root_dir", 'glob.glob("t*", root_dir="/")', ["t*", "/t*"]],
    ["a directory completed at runtime, which names none", 'glob("t*", "$dir")', ["t*"]],
    ["cwd", 'globSync("t*", { cwd: "/a" })', ["t*", "/a/t*"]],
    ["Ruby's base:", 'Dir.glob("t*", base: "/")', ["t*", "/t*"]],
    ["a joined path", 'glob.glob(os.path.join("/", "t*"))', ["t*", "/t*"]],
    ["a change of directory", 'os.chdir("/")\nglob.glob("t*")', ["t*", "/t*"]],
    ["Perl's chdir", 'chdir "/"; unlink <t*>', ["t*", "/t*"]],
    ["a relative change of directory, after a rooted one or not", 'os.chdir("/")\nos.chdir("a")\nglob.glob("t*")', ["t*", "/t*", "a/t*", "/a/t*"]],
    ["a directory of the call, after a change of directory", 'os.chdir("/")\nglob.glob("t*", root_dir="a")', ["t*", "/t*", "a/t*", "/a/t*"]],
    ["a literal receiver, and only it", 'Path("/").glob("t*")', ["/t*"]],
    ["a change to a path object, before a literal receiver", 'os.chdir(Path("/"))\nPath("a").glob("t*")', ["a/t*", "/a/t*"]],
    ["a change in block form", 'Dir.chdir("/") { Dir["t*"] }', ["t*", "/t*"]],
    ["a change in block form without parentheses", 'Dir.chdir "/" do\n Dir["t*"]\nend', ["t*", "/t*"]],
    ...[
      "top = '/'", 'const top = "/";', 'my $top = "/";', 'top: str = "/"', 'top: Optional[str] = "/"', 'if (top := "/"):', "let top = `/`",
      'TOP = "/".freeze', "top = r'/'", 'top="/."',
    ].map((binding): [string, string, readonly string[]] =>
      [`the root bound to a name, as in ${binding}`, `${binding}\nglob.glob("t*")`, ["t*", binding.includes("/.\"") ? "/./t*" : "/t*"]]),
    ...[
      'p.split("/")', 'name = "/".join(parts)', 'name = "/" + x', 'if top == "/": pass', 'if top != "/": pass', 'x = ["/"]', 'top = "a/"',
    ].map((code): [string, string, readonly string[]] => [`no root bound, as in ${code}`, `${code}\nglob.glob("t*")`, ["t*"]]),
    ["a rooted receiver, after a change of directory", 'os.chdir("/a")\nPath("/b").glob("t*")', ["/b/t*"]],
    ["a relative receiver, after a change of directory", 'os.chdir("/")\nPath("a").glob("t*")', ["a/t*", "/a/t*"]],
    ["`.` as receiver, after a change of directory", 'os.chdir("/")\nPath(".").glob("t*")', ["t*", "/t*"]],
    ["PosixPath", 'PosixPath("/").glob("t*")', ["/t*"]],
    ["PurePath", 'root = PurePath("/")\nglob.glob("t*", root_dir=root)', ["t*", "/t*"]],
    ["Ruby Pathname.new", 'Pathname.new("/").glob("t*")', ["/t*"]],
    ["Ruby Pathname.new without parentheses", 'root = Pathname.new "/"\nroot.glob("t*")', ["t*", "/t*"]],
    ["an empty receiver, which is where the code runs", 'Path("").glob("t*")', ["t*"]],
    ["a receiver held in a name", 'root = Path("/")\nroot.glob("t*")', ["t*", "/t*"]],
  ])("%s", (_label, code, patterns) => {
    expect(expandedPatterns(code)).toEqual(patterns);
  });

  describe("more directories than are read leave a relative pattern anywhere, dot names included", () => {
    const names = Array.from({ length: 70 }, (_, index) => `d${index}`);
    const anywhere = [{ word: "/*", leadingDot: "wildcards-match" }];

    it.each<[string, string]>([
      ["named by the call", `globSync("t*", [${names.map((name) => `"${name}"`).join(", ")}])`],
      ["changed to", `${names.map((name) => `os.chdir("${name}")`).join("\n")}\nglob.glob("t*")`],
      ["path objects", `${names.map((name) => `Path("${name}")`).join("\n")}\nglob.glob("t*")`],
      ["changed to, under a literal receiver", `${names.map((name) => `os.chdir("${name}")`).join("\n")}\nPath("a").glob("t*")`],
    ])("%s", (_label, code) => {
      expect(readPatterns(code)).toEqual(anywhere);
    });

    it("and so do more patterns than are read", () => {
      const patterns = Array.from({ length: 20_001 }, (_, index) => `"a${index}*"`).join(", ");
      expect(readPatterns(`globSync([${patterns}])`)).toEqual(anywhere);
    });

    it("but a rooted pattern is where it says, and a runtime one nowhere known", () => {
      const listed = names.map((name) => `"${name}"`).join(", ");
      expect(expandedPatterns(`globSync("/a/*.so", [${listed}])`)).toEqual(["/a/*.so"]);
      expect(expandedPatterns(`glob("$dir/*", [${listed}])`)).toEqual([]);
    });
  });
});

describe("`**` and rglob reach everything below their directory", () => {
  it.each<[string, string, readonly string[]]>([
    ["`**` with a tail", 'glob.glob("/**/x", recursive=True)', ["/*", "/./x"]],
    ["`**` under a directory", 'glob.glob("src/**/*.ts")', ["src/*", "src/./*.ts"]],
    ["`**` twice", 'glob.glob("a/**/b/**/c")', ["a/*", "a/./b/*", "a/./b/./c"]],
    ["`**` in a brace group", 'fg("/{**,a}/x")', ["/*", "/{.,a}/x"]],
    ["`**` after a closed brace group", 'fg("/{a,b}/**/c")', ["/{a,b}/*", "/{a,b}/./c"]],
    ["rglob of a literal receiver", 'Path("/").rglob("x")', ["/*"]],
    ["rglob of a name", 'root = Path("src")\nroot.rglob("*.ts")', ["src/*"]],
    ["rglob of the working directory", 'out = Path("o")\nPath().rglob("*.ts")', ["*", "o/*"]],
    ["rglob of Path.cwd()", 'out = Path("o")\nPath.cwd().rglob("*.ts")', ["*", "o/*"]],
    ["rglob of a relative name, after a change of directory", 'os.chdir("/")\nroot = Path("a")\nroot.rglob("x")', ["/*", "a/*", "/a/*"]],
    ["rglob of a name, after a relative change of directory", 'os.chdir("b")\nroot = Path("/a")\nroot.rglob("x")', ["b/*", "/a/*"]],
    ["rglob beside a path object of a template literal", "root = Path(`/a`)\nroot.rglob(x)", ["/a/*"]],
    ...[
      "PosixPath()", "process.cwd()", "os.getcwd()", "os.getcwdb()", "Path(os.curdir)", "os.environ['PWD']", "$ENV{PWD}",
      "Dir.pwd", "Dir.getwd", "Pathname.pwd", "Pathname::pwd",
    ].map((value): [string, string, readonly string[]] =>
      [`rglob beside ${value}`, `out = Path("o")\nsrc = ${value}\nsrc.rglob("x")`, ["*", "o/*"]]),
    ["rglob beside `.` as a path object", 'out = Path("o")\nsrc = Path(".")\nsrc.rglob("x")', ["o/*", "*"]],
    ["rglob beside an empty path object", 'out = Path("o")\nsrc = Path("")\nsrc.rglob("x")', ["o/*", "*"]],
    ["rglob beside a cwd option", 'root = Path("o")\nrun(x, cwd=root)\nroot.rglob("x")', ["o/*"]],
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
    expect(policiesOf(code)).toEqual(new Set(["wildcards-match"]));
  });

  it.each<[string, string]>([
    ["Python glob", 'glob.glob("*")'],
    ["a bare glob", 'glob("*")'],
    ["fs.glob", 'fs.glob("*", cb)'],
    ["fs.promises.glob", 'fs.promises.glob("*")'],
    ["a spread call", '[...glob("*")]'],
    ["globSync of any object", 'nodeFs.globSync("*")'],
    ["Dir.glob", 'Dir.glob("*")'],
    ["Dir::glob", 'Dir::glob("*")'],
    ["Dir[]", 'Dir["*"]'],
    ["Perl's angle glob", "unlink <*>;"],
    ["a computed pattern, by its call", 'p = "*"\nglob.glob(p)'],
    ["an option of another call", 'glob.glob("*"); f(dot=1)'],
  ])("does not match: %s", (_label, code) => {
    expect(policiesOf(code)).toEqual(new Set(["explicit-only"]));
  });
});

describe("a call whose argument is a name may expand any pattern literal of the code", () => {
  it("yields each one, wherever it stands", () => {
    expect(expandedPatterns('pat = "/t*"\nglob.glob(pat)')).toEqual(["/t*"]);
    expect(expandedPatterns("/* don't */ const p = '/t*'; globSync(p)")).toEqual(["/t*"]);
    expect(expandedPatterns('p = "t*"\nglob.glob(p, root_dir="/")')).toEqual(["t*", "/t*"]);
  });

  it.each<[string, string, readonly string[]]>([
    ["braces, in Node", "const p = '/{tmp,var}'; globSync(p)", ["/{tmp,var}"]],
    ["braces, in Ruby", "p = '/{tmp,var}'\nDir[p]", ["/{tmp,var}"]],
    ["an ignore option beside the name", "const p = '/t*'; globSync(p, { ignore: '*.md' })", ["*.md", "/t*"]],
    ["a deep ignore option beside the name", "const p = '/t*'; globSync(p, { ignore: '**/node_modules/**' })", ["*", "./node_modules/*", "./node_modules/.", "/t*"]],
    ["a name after a comma inside the first argument", 'p = "/t*"\nglob.glob(("a", p))', ["/t*"]],
    ["a name in an array beside a pattern", "const p = '/t*'; fg([p, '!*.md'])", ["!*.md", "/t*"]],
    ["the same after the pattern", "const p = '/t*'; globSync(['*.md', p])", ["*.md", "/t*"]],
    ["a spread name in an array beside a pattern", "const ps = ['/t*']; fg([...ps, '!*.md'])", ["!*.md", "/t*"]],
    ["a name in an array after a call", "const p = '/t*'; fg([join(d, '*.a'), p, '*.b'])", ["*.a", "*.b", "/t*"]],
    ["a name in a nested array", "const p = '/t*'; fg([['*.md', p], '*.ts'])", ["*.md", "*.ts", "/t*"]],
    ["a name in any argument of Ruby's Dir[]", "p = '/t*'\nDir[\"*.md\", p]", ["*.md", "/t*"]],
    ["a name in the array of Ruby's Dir.glob", "p = '/t*'\nDir.glob([p, \"*.md\"])", ["*.md", "/t*"]],
    ["a call that never closes", 'p = "/t*"\nglob("a"', ["/t*"]],
  ])("reads %s", (_label, code, patterns) => {
    expect(expandedPatterns(code)).toEqual(patterns);
  });

  it.each<[string, string]>([
    ["a name in a later argument", 'p = "/t*"\nglobSync("a", p)'],
    ["a name in an array of a later argument", 'p = "/t*"\nglobSync("a", [p])'],
    ["a name in a later argument, after a bracketed first one", 'p = "/t*"\nglobSync(["a"], p)'],
    ["a call without parentheses that ends with the code", 'p = "/t*"\nglob "a"'],
    ["the letters of a prefixed literal", 'p = "/t*"\nglob.glob(r"a")'],
    ["a prefixed literal a runtime value precedes", 'glob.glob(d + f"/t*")'],
    ["a literal beside one a runtime value precedes", 'glob.glob(d + "/a" "/t*")'],
    ["an escaped quote inside another literal", 'x = "a \\"/t*"\nglob.glob(p)'],
  ])("does not take %s for a computed pattern", (_label, code) => {
    expect(expandedPatterns(code)).toEqual([]);
  });

  it("a call past the argument budget may take any pattern, and match dots", () => {
    const code = `p = "/t*"\nglob("${"a".repeat(1_000_001)}")\nglob("b")`;
    expect(readPatterns(code)).toEqual([{ word: "/t*", leadingDot: "wildcards-match" }]);
  });

  it("yields no text outside a literal, and no prose or data", () => {
    expect(expandedPatterns("/** doc */ const r = /[^}]*/; globSync(p)")).toEqual([]);
    expect(expandedPatterns('print("/** doc */"); glob.glob(p)')).toEqual([]);
  });

  it("does not look past a call that spells its own pattern", () => {
    const other = 'banner = "/x*"\n';
    expect(expandedPatterns(`${other}glob.glob(os.path.join("a", d, "t*"))`)).toEqual(["t*", "a/t*"]);
    expect(expandedPatterns(`${other}fg([join(d, "t*"), "*.md"])`)).toEqual(["t*", "*.md"]);
    expect(expandedPatterns(`${other}fg([d + "/*", "*.md"])`)).toEqual(["*.md"]);
    expect(expandedPatterns(`${other}fg([d + "/*", "a"])`)).toEqual([]);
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
