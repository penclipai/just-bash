import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

const HOST_UNZIP = "/usr/bin/unzip";
const HAS_HOST_UNZIP = existsSync(HOST_UNZIP);

function independentCrc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Independent minimal PKZIP writer to produce external oracle archives. */
function makeExternalZip(
  entries: Array<{
    name: string;
    data: Uint8Array;
    dir?: boolean;
    deflate?: boolean;
    mode?: number;
  }>,
): Uint8Array {
  const locals: Buffer[] = [];
  const cds: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const raw = e.dir ? Buffer.alloc(0) : Buffer.from(e.data);
    const crc = independentCrc32(raw);
    const comp = !e.dir && e.deflate ? deflateRawSync(raw) : raw;
    const method = !e.dir && e.deflate ? 8 : 0;
    const dosTime = (11 << 11) | (22 << 5) | (30 >> 1);
    const dosDate = ((2024 - 1980) << 9) | (7 << 5) | 4;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, comp);

    const unixMode = e.dir ? 0o040755 : 0o100000 | (e.mode ?? 0o644);
    const extAttr = ((unixMode << 16) | (e.dir ? 0x10 : 0)) >>> 0;
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(extAttr, 38);
    cd.writeUInt32LE(offset, 42);
    cds.push(cd, nameBuf);

    offset += 30 + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cds);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cdBuf, eocd]));
}

describe.skipIf(!HAS_HOST_UNZIP)("zip/unzip host /usr/bin/unzip parity", () => {
  it("validates just-bash zip archives with host unzip -t/-l/extract", async () => {
    const allBytes = new Uint8Array(Array.from({ length: 256 }, (_, i) => i));
    const textBody = "The quick brown fox jumps over the lazy dog.\n".repeat(
      30,
    );
    const mtime = new Date(Date.UTC(2025, 4, 20, 9, 15, 0));

    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/proj/readme.txt": { content: textBody, mtime, mode: 0o644 },
        "/work/proj/bin/run.sh": {
          content: "#!/bin/sh\necho ok\n",
          mtime,
          mode: 0o755,
        },
        "/work/proj/data/bytes.bin": { content: allBytes, mtime, mode: 0o644 },
        "/work/proj/data/empty.txt": { content: "", mtime, mode: 0o644 },
        "/work/proj/utf8/café.txt": {
          content: "héllo 日本語\n",
          mtime,
          mode: 0o644,
        },
        "/work/extra.txt": { content: "added later\n", mtime, mode: 0o644 },
      },
    });
    await env.fs.mkdir("/work/proj/empty-dir", { recursive: true });

    const z1 = await env.exec("zip -r out.zip proj");
    expect(z1.exitCode).toBe(0);
    const z2 = await env.exec("zip out.zip extra.txt");
    expect(z2.exitCode).toBe(0);

    const archiveBytes = await env.fs.readFileBuffer("/work/out.zip");
    const tmp = mkdtempSync(join(tmpdir(), "just-bash-zip-parity-"));
    try {
      const zipFile = join(tmp, "out.zip");
      const outDir = join(tmp, "extracted");
      writeFileSync(zipFile, archiveBytes);

      const testOut = execFileSync(HOST_UNZIP, ["-t", zipFile], {
        encoding: "utf-8",
      });
      expect(testOut).toContain(
        `No errors detected in compressed data of ${zipFile}.`,
      );

      const listOut = execFileSync(HOST_UNZIP, ["-l", zipFile], {
        encoding: "utf-8",
      });
      expect(listOut).toContain("proj/readme.txt");
      expect(listOut).toContain("proj/bin/run.sh");
      expect(listOut).toContain("proj/data/bytes.bin");
      expect(listOut).toContain("proj/data/empty.txt");
      expect(listOut).toContain("proj/empty-dir/");
      expect(listOut).toContain("proj/utf8/café.txt");
      expect(listOut).toContain("extra.txt");

      execFileSync(HOST_UNZIP, ["-q", zipFile, "-d", outDir]);

      expect(readFileSync(join(outDir, "proj/readme.txt"), "utf-8")).toBe(
        textBody,
      );
      expect(
        new Uint8Array(readFileSync(join(outDir, "proj/data/bytes.bin"))),
      ).toEqual(allBytes);
      expect(readFileSync(join(outDir, "proj/data/empty.txt")).length).toBe(0);
      expect(readFileSync(join(outDir, "proj/utf8/café.txt"), "utf-8")).toBe(
        "héllo 日本語\n",
      );
      expect(readFileSync(join(outDir, "extra.txt"), "utf-8")).toBe(
        "added later\n",
      );
      expect(statSync(join(outDir, "proj/empty-dir")).isDirectory()).toBe(true);
      expect(statSync(join(outDir, "proj/bin/run.sh")).mode & 0o777).toBe(
        0o755,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("extracts host-verified external PKZIP archives with just-bash unzip", async () => {
    const rawBinary = new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);
    const externalZip = makeExternalZip([
      { name: "pkg/", data: new Uint8Array(0), dir: true },
      {
        name: "pkg/doc.txt",
        data: new TextEncoder().encode("line1\nline2\n".repeat(40)),
        deflate: true,
      },
      { name: "pkg/raw.bin", data: rawBinary, deflate: false },
      {
        name: "pkg/tool.sh",
        data: new TextEncoder().encode("#!/bin/sh\nexit 0\n"),
        deflate: true,
        mode: 0o755,
      },
    ]);

    const tmp = mkdtempSync(join(tmpdir(), "just-bash-unzip-parity-"));
    try {
      const zipFile = join(tmp, "ext.zip");
      const hostOut = join(tmp, "host-out");
      writeFileSync(zipFile, externalZip);

      // First prove the external archive is valid to host /usr/bin/unzip.
      const hostTest = execFileSync(HOST_UNZIP, ["-t", zipFile], {
        encoding: "utf-8",
      });
      expect(hostTest).toContain("No errors detected in compressed data");
      execFileSync(HOST_UNZIP, ["-q", zipFile, "-d", hostOut]);

      // Now verify just-bash unzip matches host extraction byte-for-byte.
      const env = new Bash({ cwd: "/work" });
      await env.fs.writeFile("/work/ext.zip", externalZip);

      const jbTest = await env.exec("unzip -t ext.zip");
      expect(jbTest.exitCode).toBe(0);
      expect(jbTest.stdout).toContain(
        "No errors detected in compressed data of ext.zip.",
      );

      const jbList = await env.exec("unzip -l ext.zip");
      expect(jbList.exitCode).toBe(0);
      expect(jbList.stdout).toContain("2024-07-04 11:22");
      expect(jbList.stdout).toContain("4 files");

      const jbExt = await env.exec("unzip -q ext.zip -d out");
      expect(jbExt.exitCode).toBe(0);

      for (const rel of ["pkg/doc.txt", "pkg/raw.bin", "pkg/tool.sh"]) {
        const hostBytes = new Uint8Array(readFileSync(join(hostOut, rel)));
        const jbBytes = await env.fs.readFileBuffer(`/work/out/${rel}`);
        expect(jbBytes).toEqual(hostBytes);
      }
      expect((await env.fs.stat("/work/out/pkg/tool.sh")).mode & 0o777).toBe(
        0o755,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
