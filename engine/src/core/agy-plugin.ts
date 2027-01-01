/**
 * Pure Antigravity CLI (`agy`) plugin generator for Loom (ADR-0233).
 *
 * Produces every file of the generated `loom` plugin directory
 * (`~/.gemini/config/plugins/loom/` or `<workspace>/.agents/plugins/loom/`):
 *  - `plugin.json` + its SVG logo (passes `agy plugin validate --strict`)
 *  - `hooks.json` wiring all 5 events to `<loomRoot>/hooks/scripts/agy-hook.sh`
 *    (deliberately NO `mcp_config.json`, keeping ADR-0232 global isolation intact)
 *  - `skills/<name>/SKILL.md` from Loom's `commands/*.md` and non-colliding
 *    `skills/<name>/SKILL.md` (guaranteeing YAML `name:` + `${CLAUDE_PLUGIN_ROOT}` expansion)
 *  - `agents/<name>.md` for all 31 Loom agents — omitting frontmatter `model:`
 *    so `invoke_subagent`'s `Model` argument pins exact model + effort, inlining
 *    preloaded skills, omitting `send_message`, injecting `ask_question` only on
 *    the 4 interactive agents, and stamping a SHA-256 integrity digest.
 *  - `.loom-generated` marker + optional `.gitignore` for workspace installs.
 *
 * Pure module: takes in-memory source files, returns a deterministic sorted
 * map of relative file paths → UTF-8 file contents. No filesystem I/O.
 */

import { agentRequiresInteractiveTransport } from "./agent-catalog-projections";
import { parseDeclaredTools } from "./agent-tools";
import { isAgyReadOnlyCommandAgent, lowerToolsForAgy } from "./agy-agent-tools";
import { sha256Hex } from "./digest";
import { canonicalPackageRoot, renderMarkdownForPi, type PreloadedSkill } from "./harness-resources";
import type { LoomAgentName } from "./model-profiles";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { quoteShellArgument } from "./shell-quoting";

export const AGY_PLUGIN_NAME = "loom";
export const AGY_GENERATED_MARKER = ".loom-generated";
export const AGY_AGENT_DIGEST_PREFIX = "LOOM_AGY_AGENT_DIGEST:";

export type AgySourceAgent = Readonly<{
  name: LoomAgentName;
  content: string;
  preloadedSkills: readonly PreloadedSkill[];
}>;

export type AgySourceSkill = Readonly<{
  name: string;
  content: string;
}>;

export type AgyPluginInput = Readonly<{
  loomRoot: string;
  version: string;
  agents: readonly AgySourceAgent[];
  commands: readonly AgySourceSkill[];
  skills: readonly AgySourceSkill[];
  includeGitignore: boolean;
}>;

export type AgyGeneratedFile = Readonly<{
  relativePath: string;
  content: string;
}>;

const LOOM_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <rect width="64" height="64" rx="14" fill="#111827"/>
  <path d="M18 16v32M32 16v32M46 16v32" stroke="#38BDF8" stroke-width="4" stroke-linecap="round"/>
  <path d="M14 24h36M14 40h36" stroke="#F8FAFC" stroke-width="4" stroke-linecap="round"/>
</svg>
`;

function renderPluginJson(version: string): string {
  return `${JSON.stringify({
    name: AGY_PLUGIN_NAME,
    version,
    description: "Loom multi-agent orchestration, guarded skill machines, and verification harness for Antigravity CLI",
    author: "peterstorm",
    repository: "https://github.com/peterstorm/loom",
    logo: "assets/logo.svg",
  }, null, 2)}\n`;
}

function renderHooksJson(loomRoot: string): string {
  const hookScript = quoteShellArgument(`${loomRoot}/hooks/scripts/agy-hook.sh`);
  const flat = (event: string, timeout: number) => [{ type: "command", command: `${hookScript} ${event}`, timeout }];
  const matched = (event: string, timeout: number) => [{ matcher: ".*", hooks: flat(event, timeout) }];
  return `${JSON.stringify({
    loom: {
      enabled: true,
      SessionStart: flat("session-start", 60),
      PreInvocation: flat("pre-invocation", 30),
      PreToolUse: matched("pre-tool-use", 60),
      PostToolUse: matched("post-tool-use", 60),
      Stop: flat("stop", 300),
    },
  }, null, 2)}\n`;
}

function extractFrontmatterBlock(content: string): Readonly<{ fm: string; body: string }> | null {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  return match === null ? null : { fm: match[1], body: match[2] };
}

function extractScalarField(fm: string, key: string): string | null {
  const re = new RegExp(`^${key}[ \\t]*:[ \\t]*(.+)$`, "m");
  const m = fm.match(re);
  if (m === null) return null;
  const raw = m[1].trim();
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function yamlQuoted(value: string): string {
  return JSON.stringify(value);
}

function agyAgentRuntimeAppendix(agent: LoomAgentName): string {
  const lines = [
    "",
    "## Antigravity CLI (`agy`) Runtime Rules",
    "",
    "- **Tool mapping**: use `read_file` for Read, `write_file` for Write, `edit_file` for Edit, and `run_command` for Bash/Grep/Glob.",
    "- **Completion**: return your full final response directly as your final assistant message. Never call `send_message`.",
  ];
  if (isAgyReadOnlyCommandAgent(agent)) {
    lines.push("- **Read-only search confinement**: this agent has no general Bash write access; `run_command` is strictly confined to read-only inspection commands (`grep`, `rg`, `find`, `ls`, `cat`, `head`, `tail`, `git status/diff/log/show`, `jq`).");
  }
  if (agentRequiresInteractiveTransport(agent)) {
    lines.push("- **User questions**: use `ask_question` directly whenever you need decisions or clarification from the operator; Antigravity CLI bubbles your question natively to the user.");
  }
  return `${lines.join("\n")}\n`;
}

/** Render one Loom agent markdown file for `agy` (omitting frontmatter `model:`), stamped with a SHA-256 integrity comment. */
export function renderAgyAgentMarkdown(
  source: AgySourceAgent,
  loomRoot: string,
): DomainResult<string, string> {
  const parsedTools = parseDeclaredTools(source.content);
  if (parsedTools.kind === "unreadable") return failure(`${source.name}: ${parsedTools.reason}`);
  const split = extractFrontmatterBlock(source.content);
  if (split === null) return failure(`${source.name}: agent markdown has no YAML frontmatter`);
  const description = extractScalarField(split.fm, "description") ?? `Loom ${source.name} subagent`;
  const tools = lowerToolsForAgy(source.name, parsedTools.kind === "tools" ? parsedTools.names : null);

  const preloaded = source.preloadedSkills.map(({ name, content }) =>
    `\n## Preloaded Loom Skill: ${name}\n\n${content.trimEnd()}\n`,
  ).join("");

  const rawBody = `${split.body.trimEnd()}\n${preloaded}${agyAgentRuntimeAppendix(source.name)}`;
  const expanded = renderMarkdownForPi(rawBody, loomRoot);
  if (!expanded.ok) return failure(`${source.name}: ${expanded.error.message}`);

  const fmLines = [
    "---",
    `name: ${source.name}`,
    `description: ${yamlQuoted(description)}`,
    "subagent: true",
    "tools:",
    ...tools.map((tool) => `  - ${tool}`),
    "---",
  ];
  const base = `${fmLines.join("\n")}\n${expanded.value}`;
  const digest = sha256Hex(base);
  return success(`${base}<!-- ${AGY_AGENT_DIGEST_PREFIX}${digest} -->\n`);
}

/** Verify that a rendered `agy` agent file carries a valid integrity stamp matching its content. */
export function verifyAgyAgentDigest(content: string): boolean {
  const marker = `\n<!-- ${AGY_AGENT_DIGEST_PREFIX}`;
  const idx = content.lastIndexOf(marker);
  if (idx < 0) return false;
  const trailer = content.slice(idx + marker.length);
  const match = /^([0-9a-f]{64}) -->\r?\n?$/.exec(trailer);
  if (match === null) return false;
  const body = `${content.slice(0, idx)}\n`;
  return sha256Hex(body) === match[1];
}

const SAFE_SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/u;

/** `agy` truncates `SKILL.md` bodies past 24,000 bytes; split larger runbooks into a companion full-runbook file. */
export const MAX_AGY_SKILL_BODY_BYTES = 23_500;

function formatSkillFrontmatter(
  name: string,
  split: ReturnType<typeof extractFrontmatterBlock>,
): string {
  if (split === null) {
    return `---\nname: ${name}\ndescription: ${yamlQuoted(`Loom ${name}`)}\n---\n`;
  }
  const extraLines = [
    ...(/^name[ \t]*:/m.test(split.fm) ? [] : [`name: ${name}`]),
    ...(/^description[ \t]*:/m.test(split.fm) ? [] : [`description: ${yamlQuoted(`Loom ${name}`)}`]),
  ];
  return extraLines.length === 0
    ? `---\n${split.fm}\n---\n`
    : `---\n${extraLines.join("\n")}\n${split.fm}\n---\n`;
}

function renderAgySkillFiles(
  skill: AgySourceSkill,
  loomRoot: string,
  companionSkill?: AgySourceSkill,
): DomainResult<readonly AgyGeneratedFile[], string> {
  if (!SAFE_SKILL_NAME.test(skill.name)) {
    return failure(`skill name ${JSON.stringify(skill.name)} must match ${SAFE_SKILL_NAME.source}`);
  }
  const expanded = renderMarkdownForPi(skill.content, loomRoot);
  if (!expanded.ok) return failure(`skill ${skill.name}: ${expanded.error.message}`);

  const extraFiles: AgyGeneratedFile[] = [];
  let commandText = expanded.value;
  if (companionSkill !== undefined) {
    const expandedCompanion = renderMarkdownForPi(companionSkill.content, loomRoot);
    if (!expandedCompanion.ok) return failure(`skill ${skill.name} companion: ${expandedCompanion.error.message}`);
    extraFiles.push({
      relativePath: `skills/${skill.name}/references/skill-runbook.md`,
      content: expandedCompanion.value,
    });
    commandText = commandText.replaceAll(
      `${loomRoot}/skills/${skill.name}/SKILL.md`,
      "references/skill-runbook.md (in this skill's directory)",
    );
  }

  const split = extractFrontmatterBlock(commandText);
  const rawBody = split === null ? commandText : split.body;
  const fmHeader = formatSkillFrontmatter(skill.name, split);
  if (Buffer.byteLength(rawBody, "utf8") <= MAX_AGY_SKILL_BODY_BYTES) {
    return success([
      { relativePath: `skills/${skill.name}/SKILL.md`, content: `${fmHeader}${split === null ? "\n" : ""}${rawBody}` },
      ...extraFiles,
    ]);
  }

  const stubBody = [
    "",
    `# Loom \`/${skill.name}\``,
    "",
    "This runbook exceeds Antigravity CLI's inline skill body cap, so its full expanded text lives in `references/full-runbook.md` in this skill's directory.",
    "",
    "**Mandatory first step:** Before taking any action, use `read_file` to read `references/full-runbook.md` (next to this `SKILL.md`) in full (in 800-line chunks if needed) and follow every requirement.",
    "",
  ].join("\n");

  return success([
    { relativePath: `skills/${skill.name}/SKILL.md`, content: `${fmHeader}${stubBody}` },
    { relativePath: `skills/${skill.name}/references/full-runbook.md`, content: rawBody.trimStart() },
    ...extraFiles,
  ]);
}

function collectAgySkillFiles(
  commands: readonly AgySourceSkill[],
  skills: readonly AgySourceSkill[],
  loomRoot: string,
): DomainResult<readonly AgyGeneratedFile[], string> {
  // Commands take precedence over same-named skills (`retro`, `review-and-fix`, `security-audit`),
  // while embedding the expanded skill runbook as a companion reference file so `agy` never
  // reads raw source files containing unexpanded `${CLAUDE_PLUGIN_ROOT}`.
  const skillByName = new Map(skills.map((skill) => [skill.name, skill]));
  const commandByName = new Map(commands.map((command) => [command.name, command]));
  const out: AgyGeneratedFile[] = [];
  for (const name of [...new Set([...skillByName.keys(), ...commandByName.keys()])].sort()) {
    const command = commandByName.get(name);
    const skill = skillByName.get(name);
    const primary = command ?? skill;
    if (primary === undefined) continue;
    const rendered = renderAgySkillFiles(primary, loomRoot, command !== undefined ? skill : undefined);
    if (!rendered.ok) return rendered;
    out.push(...rendered.value);
  }
  return success(out);
}

/** Generate the full deterministic file set of the Loom `agy` plugin. */
export function generateAgyPluginFiles(input: AgyPluginInput): DomainResult<readonly AgyGeneratedFile[], string> {
  const canonicalRoot = canonicalPackageRoot(input.loomRoot);
  if (!canonicalRoot.ok) return failure(canonicalRoot.error.message);
  const loomRoot = canonicalRoot.value;

  const files: AgyGeneratedFile[] = [
    { relativePath: "plugin.json", content: renderPluginJson(input.version) },
    { relativePath: "assets/logo.svg", content: LOOM_LOGO_SVG },
    { relativePath: "hooks.json", content: renderHooksJson(loomRoot) },
    ...(input.includeGitignore ? [{ relativePath: ".gitignore", content: "*\n" }] : []),
  ];

  for (const agent of [...input.agents].sort((a, b) => a.name.localeCompare(b.name))) {
    const rendered = renderAgyAgentMarkdown(agent, loomRoot);
    if (!rendered.ok) return rendered;
    files.push({ relativePath: `agents/${agent.name}.md`, content: rendered.value });
  }

  const skillFiles = collectAgySkillFiles(input.commands, input.skills, loomRoot);
  if (!skillFiles.ok) return skillFiles;
  files.push(...skillFiles.value);

  const manifestPaths = files.map((f) => f.relativePath).sort();
  files.push({
    relativePath: AGY_GENERATED_MARKER,
    content: `${JSON.stringify({
      schemaVersion: 1,
      generator: "loom",
      version: input.version,
      loomRoot,
      files: manifestPaths,
    }, null, 2)}\n`,
  });

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return success(Object.freeze(files.map((f) => Object.freeze(f))));
}
