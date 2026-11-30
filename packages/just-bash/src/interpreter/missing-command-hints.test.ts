import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";

describe("missing command hints", () => {
  it("adds a hint line but keeps status 127 and command -v failing", async () => {
    const env = new Bash({ commands: ["echo"] });
    const r = await env.exec(
      "python3 -c 'print(1)'; echo rc=$?; command -v pip >/dev/null; echo v=$?",
    );
    expect(r.stderr).toBe(
      "bash: python3: command not found\n" +
        "hint: Python is not available in this sandbox; use `node -e '...'` or `node file.js` for scripting instead\n",
    );
    expect(r.stdout).toBe("rc=127\nv=1\n");
  });

  it("explains package managers and native tools", async () => {
    const env = new Bash({ commands: ["echo"] });
    const r = await env.exec("pnpm i; sudo ls");
    expect(r.stderr).toContain(
      "bash: pnpm: command not found\nhint: pnpm is not available in this sandbox and packages cannot be installed; run package.json scripts with `npm run <script>`",
    );
    expect(r.stderr).toContain(
      "bash: sudo: command not found\nhint: this browser sandbox",
    );
  });

  it("explains gh, lsof, and excluded sqlite3 without faking commands", async () => {
    const env = new Bash({ commands: ["echo"] });
    const r = await env.exec(
      "gh pr list; echo gh=$?; lsof -i :3000; echo lsof=$?; sqlite3 db.sqlite .tables; echo sql=$?; command -v gh lsof sqlite3 >/dev/null; echo v=$?",
    );
    expect(r.stdout).toBe("gh=127\nlsof=127\nsql=127\nv=1\n");
    expect(r.stderr).toContain(
      "bash: gh: command not found\nhint: this browser sandbox",
    );
    expect(r.stderr).toContain(
      "bash: lsof: command not found\nhint: this browser sandbox",
    );
    expect(r.stderr).toContain(
      "bash: sqlite3: command not found\nhint: sqlite3 is not available in this browser sandbox;",
    );
    expect(r.stderr).not.toContain("Exclude 'sqlite3'");
  });

  it("leaves unknown commands unchanged", async () => {
    const env = new Bash();
    const r = await env.exec("nosuchcmd");
    expect(r.stderr).toBe("bash: nosuchcmd: command not found\n");
    expect(r.exitCode).toBe(127);
  });
});
