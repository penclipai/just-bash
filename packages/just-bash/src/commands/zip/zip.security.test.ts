import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { crc32 } from "./zip-format.js";

function craftZip(
  entries: Array<{
    name: string;
    content: string;
    isSymlink?: boolean;
    isDirectory?: boolean;
  }>,
): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const cds: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const data = e.isDirectory ? new Uint8Array(0) : enc.encode(e.content);
    const entryCrc = crc32(data);
    const unixMode = e.isSymlink
      ? 0o120777
      : e.isDirectory
        ? 0o040755
        : 0o100644;
    const extAttr = ((unixMode << 16) | (e.isDirectory ? 0x10 : 0)) >>> 0;

    const lh = new Uint8Array(30);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true);
    lhv.setUint16(4, 20, true);
    lhv.setUint16(6, 0x0800, true);
    lhv.setUint16(12, 0x0021, true);
    lhv.setUint32(14, entryCrc, true);
    lhv.setUint32(18, data.length, true);
    lhv.setUint32(22, data.length, true);
    lhv.setUint16(26, nameBytes.length, true);
    locals.push(lh, nameBytes, data);

    const cd = new Uint8Array(46);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, (3 << 8) | 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(14, 0x0021, true);
    cdv.setUint32(16, entryCrc, true);
    cdv.setUint32(20, data.length, true);
    cdv.setUint32(24, data.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(38, extAttr, true);
    cdv.setUint32(42, offset, true);
    cds.push(cd, nameBytes);

    offset += 30 + nameBytes.length + data.length;
  }

  const cdLen = cds.reduce((acc, b) => acc + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdLen, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdLen + 22);
  let pos = 0;
  for (const part of [...locals, ...cds, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

describe("zip/unzip security hardening", () => {
  it("rejects parent-traversal entries on extract", async () => {
    const env = new Bash();
    const archive = craftZip([
      { name: "../escaped.txt", content: "escape" },
      { name: "a/../../also-escaped.txt", content: "escape2" },
    ]);
    await env.fs.writeFile("/attack.zip", archive);

    const res = await env.exec("mkdir /safe && unzip -q /attack.zip -d /safe");
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("Path contains '..'");
    expect(await env.fs.exists("/escaped.txt")).toBe(false);
    expect(await env.fs.exists("/also-escaped.txt")).toBe(false);
    expect(await env.fs.exists("/safe/escaped.txt")).toBe(false);
  });

  it("rejects absolute paths and Windows drive/backslash paths", async () => {
    const env = new Bash();
    const archive = craftZip([
      { name: "/abs.txt", content: "abs" },
      { name: "C:/win.txt", content: "win" },
      { name: "..\\bs.txt", content: "bs" },
      { name: "dir\\nested.txt", content: "bs2" },
      { name: "bad\0name.txt", content: "nul" },
    ]);
    await env.fs.writeFile("/abs.zip", archive);

    const res = await env.exec("mkdir /safe && unzip -q /abs.zip -d /safe");
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("Absolute path is not allowed");
    expect(res.stderr).toContain("Path contains backslash");
    expect(res.stderr).toContain("Path contains NUL byte");
    expect(await env.fs.exists("/abs.txt")).toBe(false);
    expect(await env.fs.exists("/safe/abs.txt")).toBe(false);
    expect(await env.fs.exists("/safe/win.txt")).toBe(false);

    // Even with -j, traversal and absolute names are rejected.
    const jRes = await env.exec("unzip -qj /abs.zip -d /safe");
    expect(jRes.exitCode).toBe(2);
    expect(await env.fs.exists("/safe/abs.txt")).toBe(false);
  });

  it("blocks unsafe symlink targets inside archive", async () => {
    const env = new Bash();
    const archive = craftZip([
      { name: "rel-escape", content: "../outside", isSymlink: true },
      { name: "abs-escape", content: "/etc/passwd", isSymlink: true },
    ]);
    await env.fs.writeFile("/link.zip", archive);

    const res = await env.exec("mkdir /safe && unzip -q /link.zip -d /safe");
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toBe(
      "unzip: rel-escape: unsafe symlink target\nunzip: abs-escape: unsafe symlink target\n",
    );
    expect(await env.fs.exists("/safe/rel-escape")).toBe(false);
    expect(await env.fs.exists("/safe/abs-escape")).toBe(false);
  });

  it("blocks two-step symlink extraction inside archive", async () => {
    const env = new Bash();
    const archive = craftZip([
      { name: "sub", content: "target", isSymlink: true },
      { name: "sub/pwn.txt", content: "owned" },
    ]);
    await env.fs.writeFile("/twostep.zip", archive);

    const res = await env.exec(
      "mkdir -p /safe/target && unzip -q /twostep.zip -d /safe",
    );
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("refuses to extract through symlink");
    expect(await env.fs.exists("/safe/target/pwn.txt")).toBe(false);
  });

  it("blocks extracting through pre-existing destination symlinks", async () => {
    const env = new Bash({
      files: { "/outside/secret.txt": "original" },
    });
    await env.fs.mkdir("/safe", { recursive: true });
    await env.fs.symlink("/outside", "/safe/sub");
    await env.fs.symlink("/outside/secret.txt", "/safe/direct.txt");

    const archive = craftZip([
      { name: "sub/escaped.txt", content: "pwned" },
      { name: "direct.txt", content: "clobbered" },
    ]);
    await env.fs.writeFile("/sym.zip", archive);

    const res = await env.exec("unzip -qo /sym.zip -d /safe");
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("refuses to extract through symlink");
    expect(res.stderr).toContain("refuses to overwrite symlink");
    expect(await env.fs.exists("/outside/escaped.txt")).toBe(false);
    expect(await env.readFile("/outside/secret.txt")).toBe("original");
  });

  it("handles prototype-pollution member names safely", async () => {
    const protoKeys = [
      "constructor",
      "__proto__",
      "prototype",
      "hasOwnProperty",
      "toString",
      "valueOf",
    ];
    const files: Record<string, string> = {};
    for (const k of protoKeys) {
      files[`/work/p/${k}`] = `val-${k}`;
    }

    const env = new Bash({ cwd: "/work", files });
    const z = await env.exec("zip -rq pp.zip p");
    expect(z.exitCode).toBe(0);
    const u = await env.exec("unzip -q pp.zip -d out");
    expect(u.exitCode).toBe(0);
    for (const k of protoKeys) {
      expect(await env.readFile(`/work/out/p/${k}`)).toBe(`val-${k}`);
    }
    expect(Object.prototype.toString.call({})).toBe("[object Object]");
    expect("polluted" in Object.prototype).toBe(false);
  });
});
