import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { defineCommand } from "../custom-commands.js";
import { SecurityViolationError } from "../security/defense-in-depth-box.js";
import { ExecutionLimitError } from "./errors.js";

describe("fatal interpreter errors", () => {
  it("(( undef1++ )) aborts under set -u and set -eu", async () => {
    const nounsetOnly = await new Bash().exec(
      "set -u\n(( undef1++ ))\necho reached",
    );
    expect(nounsetOnly).toMatchObject({
      stdout: "",
      stderr: "bash: undef1: unbound variable\n",
      exitCode: 127,
    });

    const withErrexit = await new Bash().exec(
      "set -eu\n(( undef1++ ))\necho reached",
    );
    expect(withErrexit).toMatchObject({
      stdout: "",
      stderr: "bash: undef1: unbound variable\n",
      exitCode: 1,
    });
  });

  it("[[ ... ]] aborts on nounset expansion and arithmetic", async () => {
    const expansion = await new Bash().exec(
      "set -u\n[[ $undef == x ]]\necho reached",
    );
    expect(expansion).toMatchObject({
      stdout: "",
      stderr: "bash: undef: unbound variable\n",
      exitCode: 127,
    });

    const numeric = await new Bash().exec(
      "set -u\n[[ undef -eq 0 ]]\necho reached",
    );
    expect(numeric).toMatchObject({
      stdout: "",
      stderr: "bash: undef: unbound variable\n",
      exitCode: 127,
    });
  });

  it("let aborts on nounset without running next command", async () => {
    const result = await new Bash().exec(
      'set -u\nlet "undef1++"\necho reached',
    );
    expect(result).toMatchObject({
      stdout: "",
      stderr: "bash: undef1: unbound variable\n",
      exitCode: 127,
    });
  });

  it("[[ ... ]] propagates ExecutionLimitError with exit 126", async () => {
    const loopLimit = await new Bash({
      executionLimits: { maxLoopIterations: 5 },
    }).exec("[[ $(while true; do :; done) == x ]]\necho reached");
    expect(loopLimit).toMatchObject({
      stdout: "",
      stderr:
        "bash: while loop: too many iterations (5), increase executionLimits.maxLoopIterations\n",
      exitCode: ExecutionLimitError.EXIT_CODE,
    });

    const extglobDepth = await new Bash({
      executionLimits: { maxCallDepth: 2 },
    }).exec("[[ x == @(@(@(x))) ]]\necho reached");
    expect(extglobDepth).toMatchObject({
      stdout: "",
      stderr: "bash: extglob maximum depth (2) exceeded\n",
      exitCode: ExecutionLimitError.EXIT_CODE,
    });
  });

  it("${!undef} under set -u reports bad substitution", async () => {
    const unquoted = await new Bash().exec("set -u\necho ${!undef}");
    expect(unquoted).toMatchObject({
      stdout: "",
      stderr: "bash: ${!undef}: bad substitution\n",
      exitCode: 1,
    });

    const quoted = await new Bash().exec('set -u\necho "${!undef}"');
    expect(quoted).toMatchObject({
      stdout: "",
      stderr: "bash: ${!undef}: bad substitution\n",
      exitCode: 1,
    });

    const withDefault = await new Bash().exec(
      "set -u\necho ${!undef-'default'}",
    );
    expect(withDefault).toMatchObject({
      stdout: "",
      stderr: "bash: ${!undef}: bad substitution\n",
      exitCode: 1,
    });
  });

  it("nameref and alternative indirect expansion under set -u", async () => {
    const nameref = await new Bash().exec(
      'set -u\ntypeset -n ref=unset_target\necho "${!ref}"',
    );
    expect(nameref).toMatchObject({
      stdout: "unset_target\n",
      stderr: "",
      exitCode: 0,
    });

    const altArray = await new Bash().exec(
      'set -u\narr=(a b)\narrref="arr[@]"\nset -- ${unset_var+"${!arrref}"} ${!undef_ref+"${!arrref}"}\necho $#',
    );
    expect(altArray).toMatchObject({
      stdout: "0\n",
      stderr: "",
      exitCode: 0,
    });
  });

  it("indirect target lookup still aborts under set -u", async () => {
    const result = await new Bash().exec(
      'set -u\nr=unset_target\necho "${!r}"\necho reached',
    );
    expect(result).toMatchObject({
      stdout: "",
      stderr: "bash: unset_target: unbound variable\n",
      exitCode: 127,
    });
  });

  it("[[ ... ]] propagates SecurityViolationError", async () => {
    const boom = defineCommand("boom", async () => {
      throw new SecurityViolationError("blocked test op", {
        type: "eval",
        message: "blocked test op",
        path: "globalThis.eval",
        timestamp: Date.now(),
        executionId: "test",
      });
    });
    const expectedStderr =
      'bash: security violation: blocked test op\n\nThis is a defense-in-depth measure and indicates a bug in just-bash. Please report this at security@vercel.com\n\nIf this access is required by trusted host-runtime code, add "eval" to defenseInDepth.excludeViolationTypes.\n';

    const condResult = await new Bash({ customCommands: [boom] }).exec(
      "[[ $(boom) == x ]]\necho reached",
    );
    expect(condResult).toMatchObject({
      stdout: "",
      stderr: expectedStderr,
      exitCode: 1,
    });
  });
});
