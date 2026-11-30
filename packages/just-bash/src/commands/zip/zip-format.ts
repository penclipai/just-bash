/**
 * Pure PKZIP (ZIP32) reader and writer using node:zlib raw deflate/inflate.
 *
 * Uses only Uint8Array / DataView / TextEncoder / TextDecoder + node:zlib so
 * the module works identically in Node.js and browser bundles where node:zlib
 * is externalized and shimmed.
 */

import { constants, deflateRawSync, inflateRawSync } from "node:zlib";
import { utf8ByteLength } from "../../encoding.js";
import type {
  CommandExecutionBudget,
  ResourceLease,
} from "../../execution-scope.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import { sanitizeErrorMessage } from "../../fs/sanitize-error.js";
import { ExecutionAbortedError } from "../../interpreter/errors.js";
import { CodecBudget } from "../compression/codec-budget.js";

export const ZIP_METHOD_STORE = 0;
export const ZIP_METHOD_DEFLATE = 8;

const ZIP_FLAG_ENCRYPTED = 0x0001;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
const ZIP_FLAG_UTF8 = 0x0800;

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const EOCD_SIZE = 22;
const EOCD_COMMENT_LIMIT = 65535;

const ZIP32_ENTRY_LIMIT = 0xffff;
const ZIP32_SIZE_LIMIT = 0xffffffff;
const DEFAULT_EXPANSION_RATIO = 10_000;

const VERSION_MADE_BY_UNIX = (3 << 8) | 20;
const VERSION_NEEDED_STORE = 10;
const VERSION_NEEDED_DEFLATE = 20;

const UNIX_IFMT_MASK = 0o170000;
const UNIX_IFDIR = 0o040000;
const UNIX_IFREG = 0o100000;
const UNIX_IFLNK = 0o120000;
const UNIX_PERM_MASK = 0o7777;
const DOS_ATTR_DIRECTORY = 0x10;

const UNICODE_PATH_EXTRA_ID = 0x7075;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

// IEEE 802.3 CRC-32 lookup table (reflected polynomial 0xedb88320).
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let bit = 0; bit < 8; bit++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// Official Unicode CP437 mapping for bytes 0x80..0xFF.
const CP437_HIGH =
  "\u00c7\u00fc\u00e9\u00e2\u00e4\u00e0\u00e5\u00e7\u00ea\u00eb\u00e8\u00ef\u00ee\u00ec\u00c4\u00c5" +
  "\u00c9\u00e6\u00c6\u00f4\u00f6\u00f2\u00fb\u00f9\u00ff\u00d6\u00dc\u00a2\u00a3\u00a5\u20a7\u0192" +
  "\u00e1\u00ed\u00f3\u00fa\u00f1\u00d1\u00aa\u00ba\u00bf\u2310\u00ac\u00bd\u00bc\u00a1\u00ab\u00bb" +
  "\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255d\u255c\u255b\u2510" +
  "\u2514\u2534\u252c\u251c\u2500\u253c\u255e\u255f\u255a\u2554\u2569\u2566\u2560\u2550\u256c\u2567" +
  "\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256b\u256a\u2518\u250c\u2588\u2584\u258c\u2590\u2580" +
  "\u03b1\u00df\u0393\u03c0\u03a3\u03c3\u00b5\u03c4\u03a6\u0398\u03a9\u03b4\u221e\u03c6\u03b5\u2229" +
  "\u2261\u00b1\u2265\u2264\u2320\u2321\u00f7\u2248\u00b0\u2219\u00b7\u221a\u207f\u00b2\u25a0\u00a0";

function decodeCp437(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    out += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
  }
  return out;
}

export function encodeDosDateTime(date: Date): {
  dosDate: number;
  dosTime: number;
} {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    return { dosDate: (1 << 5) | 1, dosTime: 0 };
  }
  let year = date.getUTCFullYear();
  let month = date.getUTCMonth() + 1;
  let day = date.getUTCDate();
  let hours = date.getUTCHours();
  let minutes = date.getUTCMinutes();
  let seconds = date.getUTCSeconds();

  if (year < 1980) {
    year = 1980;
    month = 1;
    day = 1;
    hours = 0;
    minutes = 0;
    seconds = 0;
  } else if (year > 2107) {
    year = 2107;
    month = 12;
    day = 31;
    hours = 23;
    minutes = 59;
    seconds = 58;
  }

  const dosTime =
    ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((seconds >>> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | day;
  return { dosDate, dosTime };
}

export interface DecodedDosDateTime {
  year: number;
  month: number;
  day: number;
  hours: number;
  minutes: number;
  seconds: number;
  mtime: Date;
}

export function decodeDosDateTime(
  dosDate: number,
  dosTime: number,
): DecodedDosDateTime {
  const year = ((dosDate >>> 9) & 0x7f) + 1980;
  const rawMonth = (dosDate >>> 5) & 0x0f;
  const rawDay = dosDate & 0x1f;
  const hours = (dosTime >>> 11) & 0x1f;
  const minutes = (dosTime >>> 5) & 0x3f;
  const seconds = (dosTime & 0x1f) * 2;
  const month = rawMonth >= 1 && rawMonth <= 12 ? rawMonth : 1;
  const day = rawDay >= 1 && rawDay <= 31 ? rawDay : 1;
  return {
    year,
    month: rawMonth,
    day: rawDay,
    hours,
    minutes,
    seconds,
    mtime: new Date(Date.UTC(year, month - 1, day, hours, minutes, seconds)),
  };
}

export function formatDosDateTime(dosDate: number, dosTime: number): string {
  const d = decodeDosDateTime(dosDate, dosTime);
  const yyyy = String(d.year).padStart(4, "0");
  const mm = String(d.month).padStart(2, "0");
  const dd = String(d.day).padStart(2, "0");
  const hh = String(d.hours).padStart(2, "0");
  const min = String(d.minutes).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

export interface ZipLimits {
  maxArchiveSize: number;
  maxCompressedSize: number;
  maxEntrySize: number;
  maxEntries: number;
  maxExpansionRatio?: number;
  signal?: AbortSignal;
  executionScope?: CommandExecutionBudget;
}

export interface ZipCreateEntry {
  name: string;
  content: Uint8Array;
  isDirectory: boolean;
  mode: number;
  mtime: Date;
  level: number;
}

export interface ZipPreservedEntry {
  kind: "preserved";
  name: string;
  rawNameBytes: Uint8Array;
  flags: number;
  method: number;
  dosTime: number;
  dosDate: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  versionMadeBy: number;
  externalAttr: number;
  compressedData: Uint8Array;
}

export interface ZipNewEntry {
  kind: "new";
  entry: ZipCreateEntry;
}

export type ZipBuildItem = ZipNewEntry | ZipPreservedEntry;

export interface ZipWrittenEntry {
  name: string;
  method: number;
  uncompressedSize: number;
  compressedSize: number;
  percentSaved: number;
}

export interface ZipParsedEntry {
  name: string;
  rawNameBytes: Uint8Array;
  isDirectory: boolean;
  isSymlink: boolean;
  isEncrypted: boolean;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  dosTime: number;
  dosDate: number;
  mtime: Date;
  versionMadeBy: number;
  externalAttr: number;
  unixMode?: number;
  localHeaderOffset: number;
  compressedData: Uint8Array;
}

function parseUnicodePathExtra(
  extra: Uint8Array,
  rawNameBytes: Uint8Array,
): string | null {
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const headerId = view.getUint16(pos, true);
    const dataSize = view.getUint16(pos + 2, true);
    pos += 4;
    if (pos + dataSize > extra.length) break;
    if (headerId === UNICODE_PATH_EXTRA_ID && dataSize >= 5) {
      const version = extra[pos];
      if (version === 1) {
        const expectedCrc = view.getUint32(pos + 1, true);
        if (crc32(rawNameBytes) === expectedCrc) {
          return utf8Decoder.decode(extra.subarray(pos + 5, pos + dataSize));
        }
      }
    }
    pos += dataSize;
  }
  return null;
}

function findEocdOffset(data: Uint8Array): number {
  if (data.length < EOCD_SIZE) return -1;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const minPos = Math.max(0, data.length - EOCD_SIZE - EOCD_COMMENT_LIMIT);
  for (let pos = data.length - EOCD_SIZE; pos >= minPos; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIG) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + EOCD_SIZE + commentLen === data.length) {
        return pos;
      }
    }
  }
  return -1;
}

function checkAborted(signal: AbortSignal | undefined, label: string): void {
  if (signal?.aborted) {
    throw new ExecutionAbortedError("", `${label}: operation aborted\n`);
  }
}

export function parseZipArchive(
  data: Uint8Array,
  limits: ZipLimits,
): { entries: ZipParsedEntry[]; error?: string } {
  if (data.length > limits.maxCompressedSize) {
    return {
      entries: [],
      error: `Archive too large (max ${limits.maxCompressedSize} bytes)`,
    };
  }

  const eocdOffset = findEocdOffset(data);
  if (eocdOffset < 0) {
    return {
      entries: [],
      error:
        "End-of-central-directory signature not found.  Either this file is not a zipfile, or it constitutes one disk of a multi-part archive.",
    };
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const diskNum = view.getUint16(eocdOffset + 4, true);
  const cdStartDisk = view.getUint16(eocdOffset + 6, true);
  const diskEntries = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (
    totalEntries === ZIP32_ENTRY_LIMIT ||
    cdSize === ZIP32_SIZE_LIMIT ||
    cdOffset === ZIP32_SIZE_LIMIT
  ) {
    return {
      entries: [],
      error: "ZIP64 archives are not supported",
    };
  }

  if (diskNum !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    return {
      entries: [],
      error: "Multi-disk ZIP archives are not supported",
    };
  }

  if (totalEntries > limits.maxEntries) {
    return {
      entries: [],
      error: `Too many archive entries (max ${limits.maxEntries})`,
    };
  }

  if (cdOffset > eocdOffset || cdOffset + cdSize > eocdOffset) {
    return {
      entries: [],
      error: "Invalid ZIP central directory offset or size",
    };
  }

  const entries: ZipParsedEntry[] = [];
  const cdEnd = cdOffset + cdSize;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    checkAborted(limits.signal, "unzip");
    if (pos + CENTRAL_HEADER_SIZE > cdEnd) {
      return {
        entries: [],
        error: "Truncated ZIP central directory header",
      };
    }
    if (view.getUint32(pos, true) !== CENTRAL_DIR_HEADER_SIG) {
      return {
        entries: [],
        error: "Invalid ZIP central directory signature",
      };
    }

    const versionMadeBy = view.getUint16(pos + 4, true);
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const dosTime = view.getUint16(pos + 12, true);
    const dosDate = view.getUint16(pos + 14, true);
    const entryCrc = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const externalAttr = view.getUint32(pos + 38, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    if (
      compressedSize === ZIP32_SIZE_LIMIT ||
      uncompressedSize === ZIP32_SIZE_LIMIT ||
      localHeaderOffset === ZIP32_SIZE_LIMIT
    ) {
      return {
        entries: [],
        error: "ZIP64 entries are not supported",
      };
    }

    const recordEnd =
      pos + CENTRAL_HEADER_SIZE + nameLen + extraLen + commentLen;
    if (recordEnd > cdEnd) {
      return {
        entries: [],
        error: "Truncated ZIP central directory entry",
      };
    }

    const rawNameBytes = data.subarray(
      pos + CENTRAL_HEADER_SIZE,
      pos + CENTRAL_HEADER_SIZE + nameLen,
    );
    const extraBytes = data.subarray(
      pos + CENTRAL_HEADER_SIZE + nameLen,
      pos + CENTRAL_HEADER_SIZE + nameLen + extraLen,
    );
    pos = recordEnd;

    let name: string;
    if ((flags & ZIP_FLAG_UTF8) !== 0) {
      name = utf8Decoder.decode(rawNameBytes);
    } else {
      const unicodePath = parseUnicodePathExtra(extraBytes, rawNameBytes);
      name = unicodePath ?? decodeCp437(rawNameBytes);
    }

    if (localHeaderOffset + LOCAL_HEADER_SIZE > cdOffset) {
      return {
        entries: [],
        error: "Invalid ZIP local header offset",
      };
    }
    if (view.getUint32(localHeaderOffset, true) !== LOCAL_FILE_HEADER_SIG) {
      return {
        entries: [],
        error: "Invalid ZIP local file header signature",
      };
    }

    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart =
      localHeaderOffset + LOCAL_HEADER_SIZE + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > cdOffset || dataEnd > cdOffset) {
      return {
        entries: [],
        error: "ZIP entry data extends beyond central directory",
      };
    }

    const hostOs = versionMadeBy >>> 8;
    const unixAttr = (externalAttr >>> 16) & 0xffff;
    let isSymlink = false;
    let isDirectory = false;
    let unixMode: number | undefined;

    if (hostOs === 3 && unixAttr !== 0) {
      const fileType = unixAttr & UNIX_IFMT_MASK;
      if (fileType === UNIX_IFLNK) {
        isSymlink = true;
      } else if (fileType === UNIX_IFDIR) {
        isDirectory = true;
      }
      unixMode = unixAttr & UNIX_PERM_MASK;
    }

    if (!isSymlink) {
      if (
        name.endsWith("/") ||
        (hostOs === 0 && (externalAttr & DOS_ATTR_DIRECTORY) !== 0)
      ) {
        isDirectory = true;
      }
    }

    entries.push({
      name,
      rawNameBytes,
      isDirectory,
      isSymlink,
      isEncrypted: (flags & ZIP_FLAG_ENCRYPTED) !== 0,
      method,
      flags,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      dosTime,
      dosDate,
      mtime: decodeDosDateTime(dosDate, dosTime).mtime,
      versionMadeBy,
      externalAttr,
      unixMode,
      localHeaderOffset,
      compressedData: data.subarray(dataStart, dataEnd),
    });
  }

  return { entries };
}

export function createArchiveDecodeBudget(
  archiveByteLength: number,
  limits: ZipLimits,
): CodecBudget {
  const budget = new CodecBudget({
    maxInputBytes: limits.maxCompressedSize,
    maxOutputBytes: limits.maxArchiveSize,
    maxExpansionRatio: limits.maxExpansionRatio ?? DEFAULT_EXPANSION_RATIO,
    signal: limits.signal,
    label: "zip",
  });
  budget.acceptInput(archiveByteLength);
  return budget;
}

export class ZipDataError extends Error {
  readonly code:
    | "bad_crc"
    | "size_mismatch"
    | "unsupported_method"
    | "encrypted"
    | "limit"
    | "corrupt";
  readonly actualCrc?: number;
  readonly expectedCrc?: number;

  constructor(
    code: ZipDataError["code"],
    message: string,
    extra?: { actualCrc?: number; expectedCrc?: number },
  ) {
    super(message);
    this.name = "ZipDataError";
    this.code = code;
    this.actualCrc = extra?.actualCrc;
    this.expectedCrc = extra?.expectedCrc;
  }
}

export function validateDeclaredArchiveLimits(
  entries: readonly ZipParsedEntry[],
  limits: ZipLimits,
): string | undefined {
  let declaredTotal = 0;
  for (const entry of entries) {
    checkAborted(limits.signal, "unzip");
    if (entry.uncompressedSize > limits.maxEntrySize) {
      return `Archive entry too large (max ${limits.maxEntrySize} bytes)`;
    }
    if (entry.uncompressedSize > limits.maxArchiveSize - declaredTotal) {
      return `Decompressed archive too large (max ${limits.maxArchiveSize} bytes)`;
    }
    declaredTotal += entry.uncompressedSize;
  }
  return undefined;
}

export function decompressZipEntry(
  entry: ZipParsedEntry,
  budget: CodecBudget,
  limits: ZipLimits,
): { data: Uint8Array; lease?: ResourceLease } {
  checkAborted(limits.signal, "unzip");

  if (entry.isEncrypted) {
    throw new ZipDataError("encrypted", "encrypted entries are not supported");
  }
  if (
    entry.method !== ZIP_METHOD_STORE &&
    entry.method !== ZIP_METHOD_DEFLATE
  ) {
    throw new ZipDataError(
      "unsupported_method",
      `unsupported compression method ${entry.method}`,
    );
  }
  if (entry.uncompressedSize > limits.maxEntrySize) {
    throw new ZipDataError(
      "limit",
      `Archive entry too large (max ${limits.maxEntrySize} bytes)`,
    );
  }

  const remainingArchive = limits.maxArchiveSize - budget.outputLength;
  if (entry.uncompressedSize > remainingArchive) {
    throw new ZipDataError(
      "limit",
      `Decompressed archive too large (max ${limits.maxArchiveSize} bytes)`,
    );
  }

  if (entry.method === ZIP_METHOD_STORE) {
    if (entry.compressedData.length !== entry.uncompressedSize) {
      throw new ZipDataError(
        "size_mismatch",
        `stored entry size mismatch (expected ${entry.uncompressedSize}, got ${entry.compressedData.length})`,
      );
    }
    try {
      budget.acceptOutput(entry.compressedData.length);
    } catch (error) {
      rethrowFatalExecutionError(error);
      throw new ZipDataError(
        "limit",
        sanitizeErrorMessage(
          error instanceof Error
            ? error.message
            : "decompression limit exceeded",
        ),
      );
    }
    const actualCrc = crc32(entry.compressedData);
    if (actualCrc !== entry.crc32) {
      throw new ZipDataError(
        "bad_crc",
        `bad CRC ${actualCrc.toString(16).padStart(8, "0")}  (should be ${entry.crc32.toString(16).padStart(8, "0")})`,
        { actualCrc, expectedCrc: entry.crc32 },
      );
    }
    return { data: entry.compressedData };
  }

  const entryLimit = Math.min(limits.maxEntrySize, remainingArchive);
  const remainingLive = limits.executionScope?.remainingLiveBytes;
  const effectiveMaxOutput =
    remainingLive !== undefined
      ? Math.min(entryLimit, Math.floor(remainingLive / 2))
      : entryLimit;

  if (entry.uncompressedSize > effectiveMaxOutput) {
    if (
      remainingLive !== undefined &&
      entry.uncompressedSize > Math.floor(remainingLive / 2)
    ) {
      limits.executionScope?.reserveBytes(
        "unzip output",
        entry.uncompressedSize * 2,
        "unzip",
      );
    }
    throw new ZipDataError(
      "limit",
      `Decompressed archive too large (max ${limits.maxArchiveSize} bytes)`,
    );
  }

  // Cap inflateRawSync tightly to the declared uncompressed size (>= 1 since
  // Node rejects maxOutputLength: 0) so lying headers abort immediately.
  const maxOut = Math.max(
    1,
    Math.min(effectiveMaxOutput, entry.uncompressedSize),
  );
  let lease: ResourceLease | undefined;
  try {
    if (entry.uncompressedSize > 0) {
      lease = limits.executionScope?.reserveBytes(
        "unzip output",
        maxOut * 2,
        "unzip",
      );
    }
    // @banned-pattern-ignore: CodecBudget, prospective reservation, and zlib maxOutputLength bound allocation before decode
    const inflated = inflateRawSync(entry.compressedData, {
      maxOutputLength: maxOut,
    });
    const out = new Uint8Array(
      inflated.buffer,
      inflated.byteOffset,
      inflated.byteLength,
    );
    if (out.length !== entry.uncompressedSize) {
      throw new ZipDataError(
        "size_mismatch",
        `uncompressed size mismatch (expected ${entry.uncompressedSize}, got ${out.length})`,
      );
    }
    try {
      budget.acceptOutput(out.length);
    } catch (error) {
      rethrowFatalExecutionError(error);
      throw new ZipDataError(
        "limit",
        sanitizeErrorMessage(
          error instanceof Error
            ? error.message
            : "decompression limit exceeded",
        ),
      );
    }
    const actualCrc = crc32(out);
    if (actualCrc !== entry.crc32) {
      throw new ZipDataError(
        "bad_crc",
        `bad CRC ${actualCrc.toString(16).padStart(8, "0")}  (should be ${entry.crc32.toString(16).padStart(8, "0")})`,
        { actualCrc, expectedCrc: entry.crc32 },
      );
    }
    return { data: out, lease };
  } catch (error) {
    lease?.release();
    rethrowFatalExecutionError(error);
    if (error instanceof ZipDataError) throw error;
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new ZipDataError(
        "limit",
        `decompressed data exceeds limit (${maxOut} bytes)`,
      );
    }
    throw new ZipDataError("corrupt", "corrupt deflate stream");
  }
}

interface PreparedRecord {
  name: string;
  nameBytes: Uint8Array;
  flags: number;
  method: number;
  versionMadeBy: number;
  versionNeeded: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttr: number;
  payload: Uint8Array;
  localOffset: number;
}

function deflateBounded(
  content: Uint8Array,
  level: number,
  limits: ZipLimits,
): Uint8Array | null {
  const effectiveLevel =
    level >= 1 && level <= 9 ? level : constants.Z_DEFAULT_COMPRESSION;
  const maxOut = Math.min(limits.maxCompressedSize, content.length);
  if (maxOut <= 0) return null;

  let lease: ResourceLease | undefined;
  try {
    lease = limits.executionScope?.reserveBytes("zip deflate", maxOut, "zip");
    const compressed = deflateRawSync(content, {
      level: effectiveLevel,
      maxOutputLength: maxOut,
    });
    if (compressed.byteLength < content.byteLength) {
      return new Uint8Array(
        compressed.buffer,
        compressed.byteOffset,
        compressed.byteLength,
      );
    }
    return null;
  } catch (error) {
    rethrowFatalExecutionError(error);
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code === "ERR_BUFFER_TOO_LARGE") {
      // Deflated stream grew larger than uncompressed input: fall back to STORE.
      return null;
    }
    throw error;
  } finally {
    lease?.release();
  }
}

export function buildZipArchive(
  items: readonly ZipBuildItem[],
  limits: ZipLimits,
): { data: Uint8Array; written: ZipWrittenEntry[] } {
  if (items.length > ZIP32_ENTRY_LIMIT) {
    throw new Error(
      `Entry count exceeds ZIP32 limit (${ZIP32_ENTRY_LIMIT} entries)`,
    );
  }
  if (items.length > limits.maxEntries) {
    throw new Error(`Too many archive entries (max ${limits.maxEntries})`);
  }

  const budget = new CodecBudget({
    maxInputBytes: limits.maxArchiveSize,
    maxOutputBytes: limits.maxCompressedSize,
    signal: limits.signal,
    label: "zip",
  });

  const records: PreparedRecord[] = [];
  const written: ZipWrittenEntry[] = [];
  let localOffset = 0;
  let cdSize = 0;

  for (const item of items) {
    checkAborted(limits.signal, "zip");

    if (item.kind === "preserved") {
      if (
        item.uncompressedSize > ZIP32_SIZE_LIMIT ||
        item.compressedSize > ZIP32_SIZE_LIMIT
      ) {
        throw new Error(
          "Archive exceeds ZIP32 4 GiB limit (ZIP64 not supported)",
        );
      }
      if (item.rawNameBytes.length > ZIP32_ENTRY_LIMIT) {
        throw new Error("Archive entry name exceeds ZIP32 length limit");
      }
      if (localOffset > ZIP32_SIZE_LIMIT) {
        throw new Error(
          "Archive exceeds ZIP32 4 GiB limit (ZIP64 not supported)",
        );
      }
      const recordBytes =
        LOCAL_HEADER_SIZE + item.rawNameBytes.length + item.compressedSize;
      const cdEntryBytes = CENTRAL_HEADER_SIZE + item.rawNameBytes.length;
      budget.acceptInput(item.uncompressedSize);
      budget.acceptOutput(recordBytes + cdEntryBytes);

      records.push({
        name: item.name,
        nameBytes: item.rawNameBytes,
        flags: item.flags & ~ZIP_FLAG_DATA_DESCRIPTOR,
        method: item.method,
        versionMadeBy: item.versionMadeBy,
        versionNeeded:
          item.method === ZIP_METHOD_DEFLATE
            ? VERSION_NEEDED_DEFLATE
            : VERSION_NEEDED_STORE,
        dosTime: item.dosTime,
        dosDate: item.dosDate,
        crc: item.crc32,
        compressedSize: item.compressedSize,
        uncompressedSize: item.uncompressedSize,
        externalAttr: item.externalAttr,
        payload: item.compressedData,
        localOffset,
      });

      localOffset += recordBytes;
      cdSize += cdEntryBytes;
      continue;
    }

    const entry = item.entry;
    const content = entry.isDirectory ? new Uint8Array(0) : entry.content;
    if (content.length > ZIP32_SIZE_LIMIT) {
      throw new Error(
        "Archive exceeds ZIP32 4 GiB limit (ZIP64 not supported)",
      );
    }
    if (content.length > limits.maxEntrySize) {
      throw new Error(
        `Archive entry too large (max ${limits.maxEntrySize} bytes)`,
      );
    }

    const nameByteLen = utf8ByteLength(entry.name);
    if (nameByteLen > ZIP32_ENTRY_LIMIT) {
      throw new Error("Archive entry name exceeds ZIP32 length limit");
    }
    const nameBytes = utf8Encoder.encode(entry.name);

    budget.acceptInput(content.length);

    let method = ZIP_METHOD_STORE;
    let payload: Uint8Array = content;
    if (!entry.isDirectory && content.length > 0 && entry.level > 0) {
      const deflated = deflateBounded(content, entry.level, limits);
      if (deflated !== null && deflated.length < content.length) {
        method = ZIP_METHOD_DEFLATE;
        payload = deflated;
      }
    }

    if (payload.length > ZIP32_SIZE_LIMIT || localOffset > ZIP32_SIZE_LIMIT) {
      throw new Error(
        "Archive exceeds ZIP32 4 GiB limit (ZIP64 not supported)",
      );
    }

    const recordBytes = LOCAL_HEADER_SIZE + nameBytes.length + payload.length;
    const cdEntryBytes = CENTRAL_HEADER_SIZE + nameBytes.length;
    budget.acceptOutput(recordBytes + cdEntryBytes);

    const { dosDate, dosTime } = encodeDosDateTime(entry.mtime);
    const entryCrc = crc32(content);
    const unixType = entry.isDirectory ? UNIX_IFDIR : UNIX_IFREG;
    const unixPerm = entry.mode & UNIX_PERM_MASK;
    const dosAttr = entry.isDirectory ? DOS_ATTR_DIRECTORY : 0;
    const externalAttr = (((unixType | unixPerm) << 16) | dosAttr) >>> 0;

    records.push({
      name: entry.name,
      nameBytes,
      flags: ZIP_FLAG_UTF8,
      method,
      versionMadeBy: VERSION_MADE_BY_UNIX,
      versionNeeded:
        method === ZIP_METHOD_DEFLATE || entry.isDirectory
          ? VERSION_NEEDED_DEFLATE
          : VERSION_NEEDED_STORE,
      dosTime,
      dosDate,
      crc: entryCrc,
      compressedSize: payload.length,
      uncompressedSize: content.length,
      externalAttr,
      payload,
      localOffset,
    });

    const percentSaved =
      method === ZIP_METHOD_DEFLATE && content.length > 0
        ? Math.round((1 - payload.length / content.length) * 100)
        : 0;
    written.push({
      name: entry.name,
      method,
      uncompressedSize: content.length,
      compressedSize: payload.length,
      percentSaved,
    });

    localOffset += recordBytes;
    cdSize += cdEntryBytes;
  }

  budget.acceptOutput(EOCD_SIZE);
  const cdOffset = localOffset;
  const totalSize = cdOffset + cdSize + EOCD_SIZE;
  if (
    cdOffset > ZIP32_SIZE_LIMIT ||
    cdSize > ZIP32_SIZE_LIMIT ||
    totalSize > ZIP32_SIZE_LIMIT
  ) {
    throw new Error("Archive exceeds ZIP32 4 GiB limit (ZIP64 not supported)");
  }

  const outputLease = limits.executionScope?.reserveBytes(
    "zip archive",
    totalSize,
    "zip",
  );
  try {
    const out = new Uint8Array(totalSize);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

    let pos = 0;
    for (const rec of records) {
      view.setUint32(pos, LOCAL_FILE_HEADER_SIG, true);
      view.setUint16(pos + 4, rec.versionNeeded, true);
      view.setUint16(pos + 6, rec.flags, true);
      view.setUint16(pos + 8, rec.method, true);
      view.setUint16(pos + 10, rec.dosTime, true);
      view.setUint16(pos + 12, rec.dosDate, true);
      view.setUint32(pos + 14, rec.crc, true);
      view.setUint32(pos + 18, rec.compressedSize, true);
      view.setUint32(pos + 22, rec.uncompressedSize, true);
      view.setUint16(pos + 26, rec.nameBytes.length, true);
      view.setUint16(pos + 28, 0, true);
      pos += LOCAL_HEADER_SIZE;

      out.set(rec.nameBytes, pos);
      pos += rec.nameBytes.length;

      out.set(rec.payload, pos);
      pos += rec.payload.length;
    }

    for (const rec of records) {
      view.setUint32(pos, CENTRAL_DIR_HEADER_SIG, true);
      view.setUint16(pos + 4, rec.versionMadeBy, true);
      view.setUint16(pos + 6, rec.versionNeeded, true);
      view.setUint16(pos + 8, rec.flags, true);
      view.setUint16(pos + 10, rec.method, true);
      view.setUint16(pos + 12, rec.dosTime, true);
      view.setUint16(pos + 14, rec.dosDate, true);
      view.setUint32(pos + 16, rec.crc, true);
      view.setUint32(pos + 20, rec.compressedSize, true);
      view.setUint32(pos + 24, rec.uncompressedSize, true);
      view.setUint16(pos + 28, rec.nameBytes.length, true);
      view.setUint16(pos + 30, 0, true);
      view.setUint16(pos + 32, 0, true);
      view.setUint16(pos + 34, 0, true);
      view.setUint16(pos + 36, 0, true);
      view.setUint32(pos + 38, rec.externalAttr, true);
      view.setUint32(pos + 42, rec.localOffset, true);
      pos += CENTRAL_HEADER_SIZE;

      out.set(rec.nameBytes, pos);
      pos += rec.nameBytes.length;
    }

    view.setUint32(pos, EOCD_SIG, true);
    view.setUint16(pos + 4, 0, true);
    view.setUint16(pos + 6, 0, true);
    view.setUint16(pos + 8, records.length, true);
    view.setUint16(pos + 10, records.length, true);
    view.setUint32(pos + 12, cdSize, true);
    view.setUint32(pos + 16, cdOffset, true);
    view.setUint16(pos + 20, 0, true);

    return { data: out, written };
  } finally {
    outputLease?.release();
  }
}
