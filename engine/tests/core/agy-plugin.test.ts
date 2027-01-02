import { describe, expect, it } from "vitest";
import {
  AGY_GENERATED_MARKER,
  AGY_PLUGIN_NAME,
  generateAgyPluginFiles,
  MAX_AGY_SKILL_BODY_BYTES,
  renderAgyAgentMarkdown,
  verifyAgyAgentDigest,
} from "../../src/core/agy-plugin";

const SAMPLE_AGENT = `---
name: specify-agent
description: "Write the specification"
model: opus
model-profile: implementation
tools:
  - Read
  - Write
  - Grep
---

Use \${CLAUDE_PLUGIN_ROOT}/references/guide.md.
`;

const REVIEWER_AGENT = `---
name: code-reviewer
description: "Review code"
model: sonnet
model-profile: general-review
tools:
  - Read
  - Bash
---

Review changes at \${CLAUDE_PLUGIN_ROOT}.
`;

describe("renderAgyAgentMarkdown & verifyAgyAgentDigest", () => {
  it("omits frontmatter model:, expands root tokens, inlines preloaded skills, injects ask_question only on interactive agents, and stamps verifiable digest", () => {
    const interactive = renderAgyAgentMarkdown(
      { name: "specify-agent", content: SAMPLE_AGENT, preloadedSkills: [{ name: "spec-rules", content: "Rule body" }] },
      "/opt/loom",
    );
    expect(interactive.ok).toBe(true);
    if (!interactive.ok) return;
    expect(interactive.value).not.toMatch(/^model:/m);
    expect(interactive.value).toContain("subagent: true");
    expect(interactive.value).toContain("  - ask_question");
    expect(interactive.value).not.toContain("send_message\n");
    expect(interactive.value).toContain("/opt/loom/references/guide.md");
    expect(interactive.value).toContain("## Preloaded Loom Skill: spec-rules");
    expect(verifyAgyAgentDigest(interactive.value)).toBe(true);
    expect(verifyAgyAgentDigest(interactive.value.replace("Rule body", "Tampered"))).toBe(false);

    const reviewer = renderAgyAgentMarkdown(
      { name: "code-reviewer", content: REVIEWER_AGENT, preloadedSkills: [] },
      "/opt/loom",
    );
    expect(reviewer.ok).toBe(true);
    if (!reviewer.ok) return;
    expect(reviewer.value).not.toContain("  - ask_question");
    expect(reviewer.value).not.toContain("Read-only search confinement");
    expect(verifyAgyAgentDigest(reviewer.value)).toBe(true);

    const readOnly = renderAgyAgentMarkdown(
      { name: "decompose-agent", content: REVIEWER_AGENT.replace("code-reviewer", "decompose-agent"), preloadedSkills: [] },
      "/opt/loom",
    );
    expect(readOnly.ok).toBe(true);
    if (!readOnly.ok) return;
    expect(readOnly.value).toContain("Read-only search confinement");
  });
});

describe("generateAgyPluginFiles", () => {
  it("emits MCP-free plugin with valid matcher-grouped hooks.json, command-over-skill precedence, and large-skill splitting", () => {
    const hugeBody = `# Wave Gate\n\n${"x".repeat(MAX_AGY_SKILL_BODY_BYTES + 2000)}\n`;
    const generated = generateAgyPluginFiles({
      loomRoot: "/opt/loom",
      version: "2.0.0",
      agents: [
        { name: "code-reviewer", content: REVIEWER_AGENT, preloadedSkills: [] },
        { name: "specify-agent", content: SAMPLE_AGENT, preloadedSkills: [] },
      ],
      commands: [
        { name: "retro", content: "---\nname: retro\ndescription: Command retro\n---\nCommand version: read ${CLAUDE_PLUGIN_ROOT}/skills/retro/SKILL.md\n" },
        { name: "wave-gate", content: `---\nname: wave-gate\ndescription: Big wave gate\n---\n${hugeBody}` },
      ],
      skills: [
        { name: "retro", content: "---\nname: retro\ndescription: Skill retro\n---\nSkill body at ${CLAUDE_PLUGIN_ROOT}/engine\n" },
        { name: "helper-skill", content: "# No frontmatter\nBody at ${CLAUDE_PLUGIN_ROOT}\n" },
      ],
      includeGitignore: true,
    });
    expect(generated.ok).toBe(true);
    if (!generated.ok) return;

    const byPath = new Map(generated.value.map((f) => [f.relativePath, f.content]));
    expect(byPath.has("mcp_config.json")).toBe(false);
    expect(byPath.has(".gitignore")).toBe(true);
    expect(byPath.has(AGY_GENERATED_MARKER)).toBe(true);

    const marker = JSON.parse(byPath.get(AGY_GENERATED_MARKER)!) as Record<string, unknown>;
    expect(marker).toMatchObject({
      schemaVersion: 1,
      generator: "loom",
      loomRoot: "/opt/loom",
      version: "2.0.0",
    });
    expect(Array.isArray(marker.files)).toBe(true);

    const plugin = JSON.parse(byPath.get("plugin.json")!) as Record<string, unknown>;
    expect(plugin.name).toBe(AGY_PLUGIN_NAME);
    expect(plugin.logo).toBe("assets/logo.svg");
    const logo = byPath.get("assets/logo.svg")!;
    expect(logo).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(logo).toContain('viewBox="0 0 64 64"');
    expect(logo.trimEnd().endsWith("</svg>")).toBe(true);

    const hooks = JSON.parse(byPath.get("hooks.json")!) as { loom: Record<string, unknown[]> };
    expect(hooks.loom.SessionStart).toEqual([{ type: "command", command: "'/opt/loom/hooks/scripts/agy-hook.sh' session-start", timeout: 60 }]);
    expect(hooks.loom.PreInvocation).toEqual([{ type: "command", command: "'/opt/loom/hooks/scripts/agy-hook.sh' pre-invocation", timeout: 30 }]);
    expect(hooks.loom.Stop).toEqual([{ type: "command", command: "'/opt/loom/hooks/scripts/agy-hook.sh' stop", timeout: 300 }]);
    expect(hooks.loom.PreToolUse).toEqual([{ matcher: ".*", hooks: [{ type: "command", command: "'/opt/loom/hooks/scripts/agy-hook.sh' pre-tool-use", timeout: 60 }] }]);
    expect(hooks.loom.PostToolUse).toEqual([{ matcher: ".*", hooks: [{ type: "command", command: "'/opt/loom/hooks/scripts/agy-hook.sh' post-tool-use", timeout: 60 }] }]);

    // Command embeds colliding skill runbook as references/skill-runbook.md and rewrites references.
    expect(byPath.get("skills/retro/SKILL.md")).toContain("Command version: read references/skill-runbook.md");
    expect(byPath.get("skills/retro/SKILL.md")).not.toContain("${CLAUDE_PLUGIN_ROOT}");
    expect(byPath.get("skills/retro/references/skill-runbook.md")).toContain("Skill body at /opt/loom/engine");
    expect(byPath.get("skills/retro/references/skill-runbook.md")).not.toContain("${CLAUDE_PLUGIN_ROOT}");

    // Frontmatter synthesized when omitted.
    expect(byPath.get("skills/helper-skill/SKILL.md")).toMatch(/^---\nname: helper-skill\n/);
    expect(byPath.get("skills/helper-skill/SKILL.md")).toContain("/opt/loom");

    // Oversized skill split into concise SKILL.md + references/full-runbook.md.
    const wgSkill = byPath.get("skills/wave-gate/SKILL.md")!;
    const wgFull = byPath.get("skills/wave-gate/references/full-runbook.md")!;
    expect(Buffer.byteLength(wgSkill, "utf8")).toBeLessThanOrEqual(MAX_AGY_SKILL_BODY_BYTES);
    expect(wgSkill).toContain("references/full-runbook.md");
    expect(wgFull).toContain("# Wave Gate");
    expect(Buffer.byteLength(wgFull, "utf8")).toBeGreaterThan(MAX_AGY_SKILL_BODY_BYTES);
  });

  it("refuses unsafe or path-traversing command/skill names", () => {
    for (const bad of ["../escape", "nested/name", "UPPER", ".hidden"]) {
      const res = generateAgyPluginFiles({
        loomRoot: "/opt/loom",
        version: "2.0.0",
        agents: [],
        commands: [{ name: bad, content: "# bad\n" }],
        skills: [],
        includeGitignore: false,
      });
      expect(res.ok, bad).toBe(false);
    }
  });
});
