import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { crc32 } from "./zip-format.js";

function buildRawZip(
  entries: Array<{
    nameBytes: Uint8Array;
    data: Uint8Array;
    method?: number;
    flags?: number;
    crcOverride?: number;
    dataDescriptor?: boolean;
  }>,
): Uint8Array {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const method = entry.method ?? 0;
    const baseFlags = entry.flags ?? 0;
    const flags = entry.dataDescriptor ? baseFlags | 0x0008 : baseFlags;
    const compressed =
      method === 8 ? new Uint8Array(deflateRawSync(entry.data)) : entry.data;
    const entryCrc = entry.crcOverride ?? crc32(entry.data);

    const lh = new Uint8Array(30);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true);
    lhv.setUint16(4, 20, true);
    lhv.setUint16(6, flags, true);
    lhv.setUint16(8, method, true);
    lhv.setUint16(12, 0x0021, true);
    lhv.setUint32(14, entry.dataDescriptor ? 0 : entryCrc, true);
    lhv.setUint32(18, entry.dataDescriptor ? 0 : compressed.length, true);
    lhv.setUint32(22, entry.dataDescriptor ? 0 : entry.data.length, true);
    lhv.setUint16(26, entry.nameBytes.length, true);
    localParts.push(lh, entry.nameBytes, compressed);

    let ddLen = 0;
    if (entry.dataDescriptor) {
      const dd = new Uint8Array(16);
      const ddv = new DataView(dd.buffer);
      ddv.setUint32(0, 0x08074b50, true);
      ddv.setUint32(4, entryCrc, true);
      ddv.setUint32(8, compressed.length, true);
      ddv.setUint32(12, entry.data.length, true);
      localParts.push(dd);
      ddLen = 16;
    }

    const cd = new Uint8Array(46);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, (3 << 8) | 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, flags, true);
    cdv.setUint16(10, method, true);
    cdv.setUint16(14, 0x0021, true);
    cdv.setUint32(16, entryCrc, true);
    cdv.setUint32(20, compressed.length, true);
    cdv.setUint32(24, entry.data.length, true);
    cdv.setUint16(28, entry.nameBytes.length, true);
    cdv.setUint32(38, (0o100644 << 16) >>> 0, true);
    cdv.setUint32(42, offset, true);
    cdParts.push(cd, entry.nameBytes);

    offset += 30 + entry.nameBytes.length + compressed.length + ddLen;
  }

  const cdLen = cdParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdLen, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdLen + 22;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

describe("zip and unzip binary, UTF-8, and CP437 handling", () => {
  it("preserves all 256 byte values, nulls, and empty files", async () => {
    const allBytes = new Uint8Array(Array.from({ length: 256 }, (_, i) => i));
    const withNulls = new Uint8Array([0x00, 0xff, 0x80, 0x00, 0x7f, 0xfe]);
    const empty = new Uint8Array(0);

    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/all.bin": allBytes,
        "/work/nulls.bin": withNulls,
        "/work/empty.bin": empty,
      },
    });

    const zipped = await env.exec("zip -q bin.zip all.bin nulls.bin empty.bin");
    expect(zipped.exitCode).toBe(0);

    const extracted = await env.exec("unzip -q bin.zip -d out");
    expect(extracted.exitCode).toBe(0);
    expect(await env.fs.readFileBuffer("/work/out/all.bin")).toEqual(allBytes);
    expect(await env.fs.readFileBuffer("/work/out/nulls.bin")).toEqual(
      withNulls,
    );
    expect(await env.fs.readFileBuffer("/work/out/empty.bin")).toEqual(empty);

    // Pipe extraction through shell redirection preserves raw bytes verbatim.
    const piped = await env.exec("unzip -p bin.zip all.bin > /work/piped.bin");
    expect(piped.exitCode).toBe(0);
    expect(await env.fs.readFileBuffer("/work/piped.bin")).toEqual(allBytes);
  });

  it("handles large compressible and incompressible files", async () => {
    const compressible = new Uint8Array(150_000);
    for (let i = 0; i < compressible.length; i++) {
      compressible[i] = i % 16;
    }
    const pseudoRandom = new Uint8Array(65_536);
    let seed = 0x12345678;
    for (let i = 0; i < pseudoRandom.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pseudoRandom[i] = seed >>> 24;
    }

    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/comp.bin": compressible,
        "/work/rand.bin": pseudoRandom,
      },
    });

    const res = await env.exec("zip big.zip comp.bin rand.bin");
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("comp.bin (deflated");
    expect(res.stdout).toContain("rand.bin (stored 0%)");

    expect((await env.exec("unzip -tq big.zip")).exitCode).toBe(0);
    await env.exec("unzip -q big.zip -d out");
    expect(await env.fs.readFileBuffer("/work/out/comp.bin")).toEqual(
      compressible,
    );
    expect(await env.fs.readFileBuffer("/work/out/rand.bin")).toEqual(
      pseudoRandom,
    );
  });

  it("round-trips UTF-8 filenames and UTF-8 content", async () => {
    const env = new Bash({
      cwd: "/work",
      files: {
        "/work/日本語/café.txt": "こんにちは 🎉",
        "/work/日本語/résumé.txt": "naïve façade",
      },
    });

    const z = await env.exec("zip -rq utf8.zip 日本語");
    expect(z.exitCode).toBe(0);

    const list = await env.exec("unzip -l utf8.zip");
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain("日本語/café.txt");
    expect(list.stdout).toContain("日本語/résumé.txt");

    await env.exec("unzip -q utf8.zip -d out");
    expect(await env.readFile("/work/out/日本語/café.txt")).toBe(
      "こんにちは 🎉",
    );
    expect(await env.readFile("/work/out/日本語/résumé.txt")).toBe(
      "naïve façade",
    );
  });

  it("decodes CP437 legacy filenames when UTF-8 flag is unset", async () => {
    // CP437: 0x82 = é, 0x81 = ü, 0x94 = ö
    const cp437Name = new Uint8Array([
      0x63, 0x61, 0x66, 0x82, 0x5f, 0x81, 0x94, 0x2e, 0x74, 0x78, 0x74,
    ]);
    const archive = buildRawZip([
      {
        nameBytes: cp437Name,
        data: new TextEncoder().encode("cp437 payload"),
        method: 8,
        flags: 0,
      },
    ]);

    const env = new Bash({ cwd: "/work" });
    await env.fs.writeFile("/work/legacy.zip", archive);

    const list = await env.exec("unzip -l legacy.zip");
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain("café_üö.txt");

    const ext = await env.exec("unzip -q legacy.zip -d out");
    expect(ext.exitCode).toBe(0);
    expect(await env.readFile("/work/out/café_üö.txt")).toBe("cp437 payload");
  });

  it("reads empty valid archives and data-descriptor entries", async () => {
    const emptyArchive = buildRawZip([]);
    const ddArchive = buildRawZip([
      {
        nameBytes: new TextEncoder().encode("streamed.txt"),
        data: new TextEncoder().encode("from streaming writer"),
        method: 8,
        flags: 0x0800,
        dataDescriptor: true,
      },
    ]);

    const env = new Bash({ cwd: "/work" });
    await env.fs.writeFile("/work/empty.zip", emptyArchive);
    await env.fs.writeFile("/work/stream.zip", ddArchive);

    const listEmpty = await env.exec("unzip -l empty.zip");
    expect(listEmpty.exitCode).toBe(0);
    expect(listEmpty.stdout).toContain("0 files");

    const testStream = await env.exec("unzip -t stream.zip");
    expect(testStream.exitCode).toBe(0);
    expect(testStream.stdout).toContain("No errors detected");

    // Updating a data-descriptor archive preserves existing entry cleanly.
    await env.writeFile("/work/extra.txt", "extra");
    const upd = await env.exec("zip -q stream.zip extra.txt");
    expect(upd.exitCode).toBe(0);
    expect((await env.exec("unzip -p stream.zip streamed.txt")).stdout).toBe(
      "from streaming writer",
    );
    expect((await env.exec("unzip -p stream.zip extra.txt")).stdout).toBe(
      "extra",
    );
  });

  it("detects CRC errors, encryption, and unsupported methods", async () => {
    const badCrc = buildRawZip([
      {
        nameBytes: new TextEncoder().encode("bad.txt"),
        data: new TextEncoder().encode("hello"),
        method: 8,
        flags: 0x0800,
        crcOverride: 0xdeadbeef,
      },
    ]);
    const encrypted = buildRawZip([
      {
        nameBytes: new TextEncoder().encode("sec.txt"),
        data: new TextEncoder().encode("secret"),
        method: 0,
        flags: 0x0001,
      },
    ]);
    const unsupported = buildRawZip([
      {
        nameBytes: new TextEncoder().encode("bzip.txt"),
        data: new TextEncoder().encode("data"),
        method: 12,
        flags: 0x0800,
      },
    ]);

    const env = new Bash({ cwd: "/work" });
    await env.fs.writeFile("/work/badcrc.zip", badCrc);
    await env.fs.writeFile("/work/enc.zip", encrypted);
    await env.fs.writeFile("/work/unsup.zip", unsupported);

    const tBad = await env.exec("unzip -t badcrc.zip");
    expect(tBad.exitCode).toBe(2);
    expect(tBad.stdout).toContain("bad CRC");

    const xBad = await env.exec("unzip -q badcrc.zip -d out");
    expect(xBad.exitCode).toBe(2);
    expect(xBad.stderr).toContain("bad CRC");
    expect(await env.fs.exists("/work/out/bad.txt")).toBe(false);

    const xEnc = await env.exec("unzip -q enc.zip -d out");
    expect(xEnc.exitCode).toBe(2);
    expect(xEnc.stderr).toContain("encrypted");

    const xUnsup = await env.exec("unzip -q unsup.zip -d out");
    expect(xUnsup.exitCode).toBe(2);
    expect(xUnsup.stderr).toContain("unsupported compression method 12");
  });
});
