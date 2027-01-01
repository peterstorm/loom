import { describe, expect, it } from "vitest";
import { NO_CLI_MACHINE, type CliMachine } from "../../src/core/backend-availability";
import { CLI_BACKENDS, JUDGED_WORK, WORK_ALLOWS } from "../../src/core/cli-backend";
import { agyCustomizationRefusal, cliMachineObstacle, issuedCliObstacle } from "../../src/core/cli-machine";
import { READY_MACHINE as READY } from "../fixtures/agy-test-env";

const OWN: CliMachine = { ...READY, agyCustomizations: { ok: true, value: [".gemini/config/mcp_config.json", ".gemini/config/plugins/extra/mcp_config.json"] } };
const EVERY_WORK = ["answer", ...JUDGED_WORK] as const;

describe("what a machine lacks for a CLI run", () => {
  it("is nothing where everything is there", () => {
    for (const backend of CLI_BACKENDS) for (const work of EVERY_WORK) expect(cliMachineObstacle(work, backend, READY)).toBeNull();
  });

  it("is every program and a look around where nobody looked, so only a claude whose calls nobody judges can run", () => {
    for (const backend of CLI_BACKENDS) expect(cliMachineObstacle("read", backend, NO_CLI_MACHINE)).toContain("needs bun");
    expect(cliMachineObstacle("answer", "agy", NO_CLI_MACHINE)).toContain("runs on node, and there is none in PATH");
    expect(agyCustomizationRefusal(NO_CLI_MACHINE.agyCustomizations)).toBe("whether agy can run here could not be checked: nobody looked");
    expect(cliMachineObstacle("answer", "claude", NO_CLI_MACHINE)).toBeNull();
  });

  it("is bun for all work whose calls are judged, on either program", () => {
    for (const backend of CLI_BACKENDS) {
      for (const work of JUDGED_WORK) expect(cliMachineObstacle(work, backend, { ...READY, bun: false })).toBe(`judging what ${backend} does needs bun, and there is none in PATH`);
      expect(cliMachineObstacle("answer", backend, { ...READY, bun: false })).toBeNull();
    }
  });

  it("is node for an agy that has no commands to search with, and for the boundary of one that nobody judges", () => {
    const noNode = { ...READY, node: false };
    for (const work of JUDGED_WORK) {
      const obstacle = cliMachineObstacle(work, "agy", noNode);
      if (WORK_ALLOWS[work].commands) expect(obstacle).toBeNull();
      else expect(obstacle).toContain("needs node");
    }
    expect(cliMachineObstacle("answer", "agy", noNode)).toContain("runs on node, and there is none in PATH");
    for (const work of EVERY_WORK) expect(cliMachineObstacle(work, "claude", noNode)).toBeNull();
  });

  it("is what the operator set up for agy itself, by name, or a look for it that failed; claude leaves both out", () => {
    const unknown: CliMachine = { ...READY, agyCustomizations: { ok: false, error: "EACCES" } };
    for (const work of EVERY_WORK) {
      expect(cliMachineObstacle(work, "agy", OWN)).toMatch(/your own global customizations.*: \.gemini\/config\/mcp_config\.json, \.gemini\/config\/plugins\/extra\/mcp_config\.json\. Remove them/);
      expect(cliMachineObstacle(work, "agy", unknown)).toBe("whether agy can run here could not be checked: EACCES");
      for (const machine of [OWN, unknown]) expect(cliMachineObstacle(work, "claude", machine)).toBeNull();
    }
  });
});

describe("why a request issued to an Agent cannot go to a program on this machine", () => {
  it("is first that no answer settles it, whatever the machine has", () => {
    expect(issuedCliObstacle("code-implementer-agent", "claude", READY)).toContain("must also prove what it read or wrote");
  });

  it("asks of the machine what the role's work needs: node for a verifier, bun for a reviewer", () => {
    const [noNode, noBun] = [{ ...READY, node: false }, { ...READY, bun: false }];
    for (const verifier of ["review-verifier-agent", "security-verifier-agent", "arch-judge-agent"]) {
      expect(issuedCliObstacle(verifier, "agy", noNode)).toContain("node");
      expect(issuedCliObstacle(verifier, "agy", noBun)).toBeNull();
    }
    expect(issuedCliObstacle("code-reviewer", "agy", noNode)).toBeNull();
    expect(issuedCliObstacle("code-reviewer", "agy", noBun)).toContain("needs bun");
    for (const agent of ["review-verifier-agent", "code-reviewer"]) {
      expect(issuedCliObstacle(agent, "agy", READY)).toBeNull();
      expect(issuedCliObstacle(agent, "agy", OWN)).toContain("your own global customizations");
      expect(issuedCliObstacle(agent, "claude", OWN)).toBeNull();
    }
  });
});
