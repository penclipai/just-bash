import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("unzip core behavior", () => {
  it("extracts, tests integrity, and formats quiet levels", async () => {
    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/hello.txt": "Hello world!\n".repeat(20),
        "/work/tiny.txt": "hi",
      },
    });
    await env.exec("zip -q out.zip hello.txt tiny.txt");

    const tested = await env.exec("unzip -t out.zip");
    expect(tested.exitCode).toBe(0);
    expect(tested.stderr).toBe("");
    expect(tested.stdout).toContain("Archive:  out.zip");
    expect(tested.stdout).toContain("OK");
    expect(tested.stdout).toContain(
      "No errors detected in compressed data of out.zip.",
    );

    const tq = await env.exec("unzip -tq out.zip");
    expect(tq.exitCode).toBe(0);
    expect(tq.stdout).toBe(
      "No errors detected in compressed data of out.zip.\n",
    );

    const tqq = await env.exec("unzip -tqq out.zip");
    expect(tqq.exitCode).toBe(0);
    expect(tqq.stdout).toBe("");

    const extracted = await env.exec("unzip -d extracted out.zip");
    expect(extracted.exitCode).toBe(0);
    expect(extracted.stderr).toBe("");
    expect(extracted.stdout).toContain("inflating: extracted/hello.txt");
    expect(extracted.stdout).toContain("extracting: extracted/tiny.txt");
    expect(await env.readFile("/work/extracted/hello.txt")).toBe(
      "Hello world!\n".repeat(20),
    );
    expect(await env.readFile("/work/extracted/tiny.txt")).toBe("hi");
  });

  it("enforces -o overwrite, -n never overwrite, and default skip", async () => {
    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/a.txt": "new-content",
        "/work/dest/a.txt": "old-content",
      },
    });
    await env.exec("zip -q a.zip a.txt");

    const def = await env.exec("unzip -q a.zip -d dest");
    expect(def.exitCode).toBe(1);
    expect(def.stderr).toContain("already exists");
    expect(await env.readFile("/work/dest/a.txt")).toBe("old-content");

    const never = await env.exec("unzip -qn a.zip -d dest");
    expect(never.exitCode).toBe(0);
    expect(never.stderr).toBe("");
    expect(await env.readFile("/work/dest/a.txt")).toBe("old-content");

    const over = await env.exec("unzip -qo a.zip -d dest");
    expect(over.exitCode).toBe(0);
    expect(over.stderr).toBe("");
    expect(await env.readFile("/work/dest/a.txt")).toBe("new-content");
  });

  it("supports -j flatten, -p pipe, member filters, and -x exclude", async () => {
    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/src/a.txt": "alpha\n",
        "/work/src/debug.log": "skip\n",
        "/work/src/sub/b.txt": "beta\n",
      },
    });
    await env.exec("zip -rq all.zip src");

    const piped = await env.exec("unzip -p all.zip 'src/*.txt'");
    expect(piped.exitCode).toBe(0);
    expect(piped.stdout).toBe("alpha\nbeta\n");

    const flat = await env.exec(
      "unzip -qj all.zip src/a.txt src/sub/b.txt -d jout",
    );
    expect(flat.exitCode).toBe(0);
    expect(await env.readFile("/work/jout/a.txt")).toBe("alpha\n");
    expect(await env.readFile("/work/jout/b.txt")).toBe("beta\n");

    const excl = await env.exec("unzip -q all.zip -x '*.log' -d ex");
    expect(excl.exitCode).toBe(0);
    expect(await env.fs.exists("/work/ex/src/a.txt")).toBe(true);
    expect(await env.fs.exists("/work/ex/src/debug.log")).toBe(false);
  });

  it("handles missing archive, unmatched members, and invalid flags", async () => {
    const env = new Bash({
      cwd: "/work",
      files: { "/work/a.txt": "ok" },
    });
    await env.exec("zip -q a.zip a.txt");

    const missing = await env.exec("unzip -l no_such_archive.zip");
    expect(missing.exitCode).toBe(9);
    expect(missing.stderr).toContain("cannot find or open");

    const unmatchedList = await env.exec("unzip -l a.zip nope.txt");
    expect(unmatchedList.exitCode).toBe(11);
    expect(unmatchedList.stdout).toContain("0 files");

    const unmatchedExtract = await env.exec("unzip -q a.zip nope.txt");
    expect(unmatchedExtract.exitCode).toBe(11);
    expect(unmatchedExtract.stderr).toContain("filename not matched");

    const badOpt = await env.exec("unzip -Z a.zip");
    expect(badOpt.exitCode).toBe(10);

    const uh = await env.exec("unzip --help");
    expect(uh.exitCode).toBe(0);
    expect(uh.stdout).toContain("Usage: unzip");
  });
});
