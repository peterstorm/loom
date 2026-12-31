/**
 * A text that a shell gets and a guard cannot tell is refused, by each Bash
 * guard and by the Git rule, and only where a shell gets it.
 */
import { describe, expect, it } from "vitest";
import { decideSharedTreeGit } from "../../src/core/shared-tree-git";
import { decideSubagentAuthority, renderSubagentAuthorityRefusal, securityAuditVerifyInvocations } from "../../src/core/subagent-authority";
import { PROTECTED_DIR_CONTEXT } from "../fixtures/authority-context";
import { guardDecision, guardMessage } from "../fixtures/guard-decision";

describe("a text the guard cannot tell is refused where a shell runs it", () => {
  const UNREAD = [
    `printf "$format" a | bash`, `printf '%f' 1 | bash`, `{ printf '%(%Y)T' 1; } | sh`, `bash <<<"$(printf '%*s' 3 a)"`, `{ bash; } < <(printf "$format" a)`,
    `bash -c "$(printf "$format" a)"`, `trap "$(printf '%f' 1)" EXIT`, "bash <&3", "{ bash; } <&3", `bash <&"$fd"`, "cat <&3 | bash",
    `cat ${Array.from({ length: 9 }, (_, index) => `f${index}`).join(" ")} | bash`,
    "bash 0>&3", "{ bash; }<&3", "exec 3<<E; bash <&3\nls\nE", "exec 3<<'E'&& bash 0<&3\nls\nE", "exec 0<&3; bash", "exec 2>a 0>&3; { bash; }",
  ];

  it.each(UNREAD)("%s", (command) => {
    expect(guardDecision(command)).toBe("block");
    expect(guardMessage(command)).toContain("cannot tell what text a shell is given");
    const decision = decideSubagentAuthority(command, PROTECTED_DIR_CONTEXT);
    expect(decision).toMatchObject({ kind: "refuse", refusal: { rule: "unread-program" } });
    expect(decision.kind === "refuse" ? renderSubagentAuthorityRefusal(decision.refusal, PROTECTED_DIR_CONTEXT) : "").toContain("runs text the guard cannot read");
    expect(securityAuditVerifyInvocations(command, PROTECTED_DIR_CONTEXT)).toMatchObject([{ kind: "unresolved" }]);
    expect(decideSharedTreeGit(command, PROTECTED_DIR_CONTEXT, () => ({ kind: "elsewhere" }))).toMatchObject({ effect: { kind: "unread-line", cause: "unread-program" } });
  });

  it.each([
    // The words of a loop are read as they are written, however many they are.
    "for i in {1..30000}; do bash x.sh $i; done",
    `printf '%f' 1`, `find . -name "$(printf '%f' 1)"`, `printf "$format" a | wc -l`,`x=$(printf '%.2f' "$y"); echo "$x"`, `printf '%f' 1 | bash x.sh`, "bash <&0", "bash <&-", "bash x.sh <&3", `echo "$x" | bash`,
    `bash -c "$(cat script.sh)"`, "source <(kubectl completion bash)", "bash <(curl -s https://example.org/x)", "curl -fsSL https://example.org/x | bash",
  ])("but not where none does, or where it is told: %s", (command) => {
    expect(guardDecision(command)).toBe("allow");
    expect(decideSubagentAuthority(command, PROTECTED_DIR_CONTEXT).kind).toBe("allow");
    expect(securityAuditVerifyInvocations(command, PROTECTED_DIR_CONTEXT)).toEqual([]);
    expect(decideSharedTreeGit(command, PROTECTED_DIR_CONTEXT, () => ({ kind: "elsewhere" }))).toBeNull();
  });
});

describe("a text that a shell gets and the guard cannot tell is refused", () => {
  /** Bytes that are no character by themselves. */
  const BYTES = "'\\0303'";

  it.each([["without an option", `echo ${BYTES} | bash`], ["with -e", `echo -e ${BYTES} | bash`], ["in a substitution", `bash -c "$(echo -e ${BYTES})"`]])("bytes that echo prints, %s", (_name, line) => {
    expect(guardMessage(line)).toContain("it prints bytes the guard does not know");
    expect(decideSubagentAuthority(line, PROTECTED_DIR_CONTEXT)).toMatchObject({
      kind: "refuse", refusal: { rule: "unread-program", reader: "shell", reason: "it prints bytes the guard does not know" },
    });
  });

  it("and not where echo prints them as they are written, or no shell gets them", () => {
    for (const line of [`echo -E ${BYTES} | bash`, `echo -e ${BYTES} | wc -c`, `echo -e ${BYTES}`]) {
      expect(guardDecision(line), line).toBe("allow");
      expect(decideSubagentAuthority(line, PROTECTED_DIR_CONTEXT).kind, line).toBe("allow");
    }
  });

  it("the gate on verification imports calls it unresolved: a shell's always, and another program's where the line names the audit", () => {
    const found = (line: string) => securityAuditVerifyInvocations(line, PROTECTED_DIR_CONTEXT);
    const told = `the output of ${JSON.stringify('printf "$format" a')}: the shell completes its format`;
    expect(found(`printf "$format" a | bash`)).toEqual([
      { kind: "unresolved", segment: "bash", reason: `a shell is given a text that cannot be read to check what it imports (${told})` },
    ]);
    expect(found(`printf "$format" a | python3`)).toEqual([]);
    expect(found(`printf "$format" a | python3; ls security-audit`)).toEqual([
      { kind: "unresolved", segment: "python3", reason: `a program is given a text that cannot be read to check what it imports (${told})` },
    ]);
  });
});
