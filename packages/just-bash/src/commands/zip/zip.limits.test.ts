import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import {
  buildZipArchive,
  crc32,
  parseZipArchive,
  type ZipBuildItem,
} from "./zip-format.js";

function craftSingleChunkBomb(
  chunk: Uint8Array,
  declaredSize: number,
  cdCount: number,
): Uint8Array {
  const compressed = new Uint8Array(deflateRawSync(chunk, { level: 9 }));
  const entryCrc = crc32(chunk);
  const localName = new TextEncoder().encode("f000");

  const lh = new Uint8Array(30);
  const lhv = new DataView(lh.buffer);
  lhv.setUint32(0, 0x04034b50, true);
  lhv.setUint16(4, 20, true);
  lhv.setUint16(6, 0x0800, true);
  lhv.setUint16(8, 8, true);
  lhv.setUint16(12, 0x0021, true);
  lhv.setUint32(14, entryCrc, true);
  lhv.setUint32(18, compressed.length, true);
  lhv.setUint32(22, declaredSize, true);
  lhv.setUint16(26, localName.length, true);

  const cdOffset = 30 + localName.length + compressed.length;
  const cdParts: Uint8Array[] = [];
  for (let i = 0; i < cdCount; i++) {
    const name = new TextEncoder().encode(
      cdCount === 1 ? "bomb.txt" : `f${String(i).padStart(3, "0")}`,
    );
    const cd = new Uint8Array(46);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, (3 << 8) | 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(10, 8, true);
    cdv.setUint16(14, 0x0021, true);
    cdv.setUint32(16, entryCrc, true);
    cdv.setUint32(20, compressed.length, true);
    cdv.setUint32(24, declaredSize, true);
    cdv.setUint16(28, name.length, true);
    cdv.setUint32(38, (0o100644 << 16) >>> 0, true);
    cdv.setUint32(42, 0, true);
    cdParts.push(cd, name);
  }
  const cdSize = cdParts.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, cdCount, true);
  ev.setUint16(10, cdCount, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const out = new Uint8Array(cdOffset + cdSize + 22);
  let pos = 0;
  for (const part of [lh, localName, compressed, ...cdParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

describe("zip/unzip resource limits and zip-bomb protection", () => {
  it("enforces maxArchiveEntryBytes and maxArchiveBytes on unzip", async () => {
    const maker = new Bash({
      cwd: "/work",
      files: {
        "/work/a.txt": "A".repeat(4096),
        "/work/b.txt": "B".repeat(4096),
      },
    });
    await maker.exec("zip -q bomb.zip a.txt b.txt");
    const zipBytes = await maker.fs.readFileBuffer("/work/bomb.zip");

    const entryLimited = new Bash({
      executionLimits: { maxArchiveEntryBytes: 1024 },
    });
    await entryLimited.fs.writeFile("/bomb.zip", zipBytes);
    const r1 = await entryLimited.exec("unzip -q /bomb.zip -d /out");
    expect(r1.exitCode).toBe(2);
    expect(r1.stderr).toContain("Archive entry too large (max 1024 bytes)");
    expect(await entryLimited.fs.exists("/out/a.txt")).toBe(false);

    const archiveLimited = new Bash({
      executionLimits: { maxArchiveEntryBytes: 5000, maxArchiveBytes: 6000 },
    });
    await archiveLimited.fs.writeFile("/bomb.zip", zipBytes);
    const r2 = await archiveLimited.exec("unzip -q /bomb.zip -d /out");
    expect(r2.exitCode).toBe(2);
    expect(r2.stderr).toContain(
      "Decompressed archive too large (max 6000 bytes)",
    );
    expect(await archiveLimited.fs.exists("/out/a.txt")).toBe(false);
  });

  it("enforces maxArchiveEntries and maxArchiveCompressedBytes", async () => {
    const maker = new Bash({
      cwd: "/work",
      files: { "/work/1.txt": "1", "/work/2.txt": "2", "/work/3.txt": "3" },
    });
    await maker.exec("zip -q many.zip 1.txt 2.txt 3.txt");
    const zipBytes = await maker.fs.readFileBuffer("/work/many.zip");

    const entryCap = new Bash({ executionLimits: { maxArchiveEntries: 2 } });
    await entryCap.fs.writeFile("/many.zip", zipBytes);
    const r1 = await entryCap.exec("unzip -l /many.zip");
    expect(r1.exitCode).toBe(2);
    expect(r1.stderr).toContain("Too many archive entries (max 2)");

    const compCap = new Bash({
      executionLimits: { maxArchiveCompressedBytes: 64 },
    });
    await compCap.fs.writeFile("/many.zip", zipBytes);
    const r2 = await compCap.exec("unzip -l /many.zip");
    expect(r2.exitCode).toBe(2);
    expect(r2.stderr).toContain("Archive too large (max 64 bytes)");
  });

  it("stops lying-header zip bombs via zlib maxOutputLength", async () => {
    const lying = craftSingleChunkBomb(
      new Uint8Array(65_536).fill(0x41),
      16,
      1,
    );
    const env = new Bash();
    await env.fs.writeFile("/lying.zip", lying);

    const res = await env.exec("unzip -q /lying.zip -d /out");
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("exceeds limit (16 bytes)");
    expect(await env.fs.exists("/out/bomb.txt")).toBe(false);

    const testRes = await env.exec("unzip -t /lying.zip");
    expect(testRes.exitCode).toBe(2);
    expect(testRes.stderr).toContain("exceeds limit (16 bytes)");
  });

  it("stops overlapping-entry zip bombs via archive budget", async () => {
    const overlapping = craftSingleChunkBomb(
      new Uint8Array(20_000).fill(0x5a),
      20_000,
      100,
    );
    const env = new Bash({ executionLimits: { maxArchiveBytes: 500_000 } });
    await env.fs.writeFile("/zbsm.zip", overlapping);

    const res = await env.exec("unzip -t /zbsm.zip");
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("Decompressed archive too large");
  });

  it("reserves live bytes prospectively under tiny maxLiveBytes", async () => {
    const maker = new Bash({ files: { "/payload": "x".repeat(256) } });
    await maker.exec("zip -q /arc.zip /payload");
    const arcBytes = await maker.fs.readFileBuffer("/arc.zip");

    const zipLimited = new Bash({
      files: { "/payload": "x".repeat(128) },
      executionLimits: { maxInputBytes: 4096, maxLiveBytes: 64 },
    });
    const zr = await zipLimited.exec("zip -q /out.zip /payload");
    expect(zr.exitCode).toBe(126);
    expect(zr.stderr).toMatch(/live byte limit exceeded/);

    const unzipLimited = new Bash({
      executionLimits: { maxInputBytes: 4096, maxLiveBytes: 128 },
    });
    await unzipLimited.fs.writeFile("/arc.zip", arcBytes);
    const ur = await unzipLimited.exec("unzip -q /arc.zip -d /out");
    expect(ur.exitCode).toBe(126);
    expect(ur.stderr).toMatch(/live byte limit exceeded/);
  });

  it("rejects > 65535 entries and ZIP64 sentinels cleanly", () => {
    const tooMany: ZipBuildItem[] = [];
    const empty = new Uint8Array(0);
    const now = new Date(Date.UTC(2025, 0, 1));
    for (let i = 0; i < 65_536; i++) {
      tooMany.push({
        kind: "new",
        entry: {
          name: `f${i}`,
          content: empty,
          isDirectory: false,
          mode: 0o644,
          mtime: now,
          level: 0,
        },
      });
    }
    expect(() =>
      buildZipArchive(tooMany, {
        maxArchiveSize: 1024 * 1024 * 1024,
        maxCompressedSize: 512 * 1024 * 1024,
        maxEntrySize: 512 * 1024 * 1024,
        maxEntries: 1_000_000,
      }),
    ).toThrow(/ZIP32 limit \(65535 entries\)/);

    const fakeZip64 = new Uint8Array(22);
    const view = new DataView(fakeZip64.buffer);
    view.setUint32(0, 0x06054b50, true);
    view.setUint16(8, 0xffff, true);
    view.setUint16(10, 0xffff, true);
    const parsed = parseZipArchive(fakeZip64, {
      maxArchiveSize: 1024 * 1024,
      maxCompressedSize: 1024 * 1024,
      maxEntrySize: 1024 * 1024,
      maxEntries: 1000,
    });
    expect(parsed.error).toBe("ZIP64 archives are not supported");
  });

  it("honors cancellation via AbortSignal", async () => {
    const env = new Bash({ cwd: "/work", files: { "/work/a.txt": "hello" } });
    const ac = new AbortController();
    ac.abort();

    const z = await env.exec("zip a.zip a.txt", { signal: ac.signal });
    expect(z.exitCode).toBe(124);
    expect(() =>
      buildZipArchive(
        [
          {
            kind: "new",
            entry: {
              name: "a.txt",
              content: new Uint8Array([1]),
              isDirectory: false,
              mode: 0o644,
              mtime: new Date(),
              level: 0,
            },
          },
        ],
        {
          maxArchiveSize: 1024,
          maxCompressedSize: 1024,
          maxEntrySize: 1024,
          maxEntries: 10,
          signal: ac.signal,
        },
      ),
    ).toThrow(/aborted/);
  });
});
