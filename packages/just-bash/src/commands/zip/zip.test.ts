import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("zip core behavior", () => {
  it("creates archive with Info-ZIP adding lines and timestamps", async () => {
    const mtime = new Date(Date.UTC(2025, 2, 15, 14, 35, 10));
    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/hello.txt": {
          content: "Hello world!\n".repeat(20),
          mtime,
          mode: 0o644,
        },
        "/work/tiny.txt": { content: "hi", mtime, mode: 0o644 },
      },
    });

    const zipped = await env.exec("zip out.zip hello.txt tiny.txt");
    expect(zipped.exitCode).toBe(0);
    expect(zipped.stderr).toBe("");
    expect(zipped.stdout).toMatch(
      /^ {2}adding: hello\.txt \(deflated \d+%\)\n {2}adding: tiny\.txt \(stored 0%\)\n$/,
    );

    const listed = await env.exec("unzip -l out.zip");
    expect(listed.exitCode).toBe(0);
    expect(listed.stderr).toBe("");
    expect(listed.stdout).toBe(
      [
        "Archive:  out.zip",
        "  Length      Date    Time    Name",
        "---------  ---------- -----   ----",
        "      260  2025-03-15 14:35   hello.txt",
        "        2  2025-03-15 14:35   tiny.txt",
        "---------                     -------",
        "      262                     2 files",
        "",
      ].join("\n"),
    );
  });

  it("appends .zip suffix automatically when omitted", async () => {
    const env = new Bash({
      cwd: "/work",
      files: { "/work/a.txt": "alpha" },
    });

    const res = await env.exec("zip -q myarchive a.txt");
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("");
    expect(await env.fs.exists("/work/myarchive.zip")).toBe(true);

    const list = await env.exec("unzip -l myarchive");
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain("Archive:  myarchive.zip");
    expect(list.stdout).toContain("a.txt");

    const jar = await env.exec("zip -q bundle.jar a.txt");
    expect(jar.exitCode).toBe(0);
    expect(await env.fs.exists("/work/bundle.jar")).toBe(true);
    expect(await env.fs.exists("/work/bundle.jar.zip")).toBe(false);
  });

  it("handles -r recursion vs non-recursive directory entries", async () => {
    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/dir/a.txt": "one",
        "/work/dir/sub/b.txt": "two",
      },
    });
    await env.fs.mkdir("/work/dir/empty", { recursive: true });

    const nonRec = await env.exec("zip flatdir.zip dir");
    expect(nonRec.exitCode).toBe(0);
    expect(nonRec.stdout).toBe("  adding: dir/ (stored 0%)\n");
    const nonRecList = await env.exec("unzip -l flatdir.zip");
    expect(nonRecList.stdout).toContain("dir/");
    expect(nonRecList.stdout).toContain("1 file");

    const rec = await env.exec("zip -r full.zip dir");
    expect(rec.exitCode).toBe(0);
    const recList = await env.exec("unzip -l full.zip");
    expect(recList.stdout).toContain("dir/");
    expect(recList.stdout).toContain("dir/a.txt");
    expect(recList.stdout).toContain("dir/empty/");
    expect(recList.stdout).toContain("dir/sub/");
    expect(recList.stdout).toContain("dir/sub/b.txt");
    expect(recList.stdout).toContain("5 files");

    const ext = await env.exec("unzip -q full.zip -d out");
    expect(ext.exitCode).toBe(0);
    expect(ext.stdout).toBe("");
    expect((await env.fs.stat("/work/out/dir/empty")).isDirectory).toBe(true);
    expect(await env.readFile("/work/out/dir/sub/b.txt")).toBe("two");
  });

  it("supports -j junk paths and rejects basename collisions", async () => {
    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/dir/a.txt": "A",
        "/work/dir/sub/b.txt": "B",
      },
    });

    const zipped = await env.exec("zip -rj flat.zip dir");
    expect(zipped.exitCode).toBe(0);
    const list = await env.exec("unzip -l flat.zip");
    expect(list.stdout).toContain("a.txt");
    expect(list.stdout).toContain("b.txt");
    expect(list.stdout).not.toContain("dir/");
    expect(list.stdout).toContain("2 files");

    await env.writeFile("/work/dir/sub/a.txt", "dup");
    const dup = await env.exec("zip -rj dup.zip dir");
    expect(dup.exitCode).toBe(16);
    expect(dup.stderr).toContain("cannot repeat names");
  });

  it("supports -0 store-only and -1..-9 compression levels", async () => {
    const payload = "compressible data ".repeat(200);
    const env = new Bash({
      cwd: "/work",
      files: { "/work/data.txt": payload },
    });

    const stored = await env.exec("zip -0 s.zip data.txt");
    expect(stored.exitCode).toBe(0);
    expect(stored.stdout).toBe("  adding: data.txt (stored 0%)\n");

    const best = await env.exec("zip -9 b.zip data.txt");
    expect(best.exitCode).toBe(0);
    expect(best.stdout).toMatch(/adding: data\.txt \(deflated \d+%\)/);

    const sSize = (await env.fs.stat("/work/s.zip")).size;
    const bSize = (await env.fs.stat("/work/b.zip")).size;
    expect(bSize).toBeLessThan(sSize);
    expect((await env.exec("unzip -p b.zip data.txt")).stdout).toBe(payload);
  });

  it("excludes matching files with -x before or after paths", async () => {
    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/src/app.ts": "code",
        "/work/src/debug.log": "log1",
        "/work/src/sub/err.log": "log2",
        "/work/src/sub/temp.tmp": "tmp",
      },
    });

    const res = await env.exec("zip -rq out.zip src -x '*.log' '*.tmp'");
    expect(res.exitCode).toBe(0);
    const list = await env.exec("unzip -l out.zip");
    expect(list.stdout).toContain("src/app.ts");
    expect(list.stdout).not.toContain("debug.log");
    expect(list.stdout).not.toContain("err.log");
    expect(list.stdout).not.toContain("temp.tmp");

    const before = await env.exec("zip -rq -x '*.log' out2.zip src");
    expect(before.exitCode).toBe(0);
    const list2 = await env.exec("unzip -l out2.zip");
    expect(list2.stdout).toContain("src/sub/temp.tmp");
    expect(list2.stdout).not.toContain("debug.log");
  });

  it("updates existing archive and honors -u mtime check", async () => {
    const t1 = new Date(Date.UTC(2025, 0, 1, 10, 0, 0));
    const t2 = new Date(Date.UTC(2025, 0, 1, 10, 5, 0));
    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/a.txt": { content: "v1", mtime: t1 },
        "/work/b.txt": { content: "orig", mtime: t1 },
      },
    });

    await env.exec("zip -q arc.zip a.txt");
    const addSecond = await env.exec("zip arc.zip b.txt");
    expect(addSecond.exitCode).toBe(0);
    expect(addSecond.stdout).toBe("  adding: b.txt (stored 0%)\n");

    const noChange = await env.exec("zip -u arc.zip a.txt");
    expect(noChange.exitCode).toBe(0);
    expect(noChange.stdout).toBe("");

    await env.writeFile("/work/a.txt", "v2");
    await env.fs.utimes("/work/a.txt", t2, t2);
    await env.writeFile("/work/c.txt", "new");
    const upd = await env.exec("zip -u arc.zip a.txt c.txt");
    expect(upd.exitCode).toBe(0);
    expect(upd.stdout).toContain("updating: a.txt");
    expect(upd.stdout).toContain("adding: c.txt");

    expect((await env.exec("unzip -p arc.zip a.txt")).stdout).toBe("v2");
    expect((await env.exec("unzip -p arc.zip b.txt")).stdout).toBe("orig");
    expect((await env.exec("unzip -p arc.zip c.txt")).stdout).toBe("new");
  });

  it("reports missing inputs with exit 12 and exit 18", async () => {
    const env = new Bash({
      cwd: "/work",
      files: { "/work/present.txt": "ok" },
    });

    const allMissing = await env.exec("zip a.zip nope.txt");
    expect(allMissing.exitCode).toBe(12);
    expect(allMissing.stderr).toContain(
      "zip warning: name not found or no read permission",
    );
    expect(await env.fs.exists("/work/a.zip")).toBe(false);

    const partial = await env.exec("zip b.zip present.txt missing.txt");
    expect(partial.exitCode).toBe(18);
    expect(partial.stderr).toContain(
      "zip warning: name not found or no read permission",
    );
    expect((await env.exec("unzip -p b.zip present.txt")).stdout).toBe("ok");

    const badOpt = await env.exec("zip -Z a.zip present.txt");
    expect(badOpt.exitCode).toBe(16);
  });

  it("round-trips permissions, -@, dot-zip self-skip, and file", async () => {
    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/run.sh": { content: "#!/bin/sh\necho hi\n", mode: 0o755 },
        "/work/sub/note.txt": { content: "notes", mode: 0o600 },
      },
    });

    const viaStdin = await env.exec(
      "printf 'run.sh\\nsub/note.txt\\n' | zip -q -@ arc.zip",
    );
    expect(viaStdin.exitCode).toBe(0);
    await env.exec("unzip -q arc.zip -d out");
    expect((await env.fs.stat("/work/out/run.sh")).mode & 0o777).toBe(0o755);
    expect((await env.fs.stat("/work/out/sub/note.txt")).mode & 0o777).toBe(
      0o600,
    );

    const d1 = await env.exec("zip -rq dot.zip .");
    expect(d1.exitCode).toBe(0);
    const d2 = await env.exec("zip -rq dot.zip .");
    expect(d2.exitCode).toBe(0);
    const list = await env.exec("unzip -lq dot.zip");
    expect(list.stdout).toContain("run.sh");
    expect(list.stdout).not.toContain("dot.zip");

    const fileType = await env.exec("file dot.zip");
    expect(fileType.exitCode).toBe(0);
    expect(fileType.stdout).toContain("Zip archive data");

    const zh = await env.exec("zip --help");
    expect(zh.exitCode).toBe(0);
    expect(zh.stdout).toContain("Usage: zip");
  });
});
