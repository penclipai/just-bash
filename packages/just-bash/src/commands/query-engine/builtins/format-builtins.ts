/**
 * Format-related jq builtins (@ prefixed)
 *
 * Handles encoding/formatting functions like @base64, @uri, @csv, @json, etc.
 */

import type { QueryValue } from "../value-operations.js";
import { getValueDepth } from "../value-operations.js";
import { formatSh } from "./sh-format.js";

// Default max depth for nested structures
const DEFAULT_MAX_JQ_DEPTH = 2000;

function bytesToBinaryString(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const chunkSize = 32 * 1024;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.length);
    let chunk = "";
    for (let i = offset; i < end; i++) {
      chunk += String.fromCharCode(bytes[i]);
    }
    chunks.push(chunk);
  }
  return chunks.join("");
}

function toFormatString(value: QueryValue, maxDepth?: number): string | null {
  if (typeof value === "string") return value;
  if (value === undefined) return "null";
  const effectiveMaxDepth = maxDepth ?? DEFAULT_MAX_JQ_DEPTH;
  if (getValueDepth(value, effectiveMaxDepth + 1) > effectiveMaxDepth) {
    return null;
  }
  return JSON.stringify(value);
}

function encodeBase64(text: string): string {
  // Use Buffer for Node.js, btoa for browser
  if (typeof Buffer !== "undefined") {
    return Buffer.from(text, "utf-8").toString("base64");
  }
  const bytes = new TextEncoder().encode(text);
  return btoa(bytesToBinaryString(bytes));
}

function truncJsonString(text: string): string {
  const json = JSON.stringify(text);
  return json.length > 14 ? `${json.slice(0, 11)}...` : json;
}

function decodeBase64Char(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (code === 43) return 62;
  if (code === 47) return 63;
  return -1;
}

function decodeBase64(text: string): string {
  let end = text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 61) {
      end = i;
      break;
    }
    if (decodeBase64Char(code) === -1) {
      throw new Error(
        `string (${truncJsonString(text)}) is not valid base64 data`,
      );
    }
  }
  if (end % 4 === 1) {
    throw new Error(
      `string (${truncJsonString(text)}) trailing base64 byte found`,
    );
  }
  const bytes = new Uint8Array(Math.floor((end * 3) / 4));
  let out = 0;
  let i = 0;
  while (i + 3 < end) {
    const a = decodeBase64Char(text.charCodeAt(i));
    const b = decodeBase64Char(text.charCodeAt(i + 1));
    const c = decodeBase64Char(text.charCodeAt(i + 2));
    const d = decodeBase64Char(text.charCodeAt(i + 3));
    bytes[out++] = (a << 2) | (b >> 4);
    bytes[out++] = ((b & 0xf) << 4) | (c >> 2);
    bytes[out++] = ((c & 0x3) << 6) | d;
    i += 4;
  }
  const rem = end - i;
  if (rem === 2) {
    const a = decodeBase64Char(text.charCodeAt(i));
    const b = decodeBase64Char(text.charCodeAt(i + 1));
    bytes[out++] = (a << 2) | (b >> 4);
  } else if (rem === 3) {
    const a = decodeBase64Char(text.charCodeAt(i));
    const b = decodeBase64Char(text.charCodeAt(i + 1));
    const c = decodeBase64Char(text.charCodeAt(i + 2));
    bytes[out++] = (a << 2) | (b >> 4);
    bytes[out++] = ((b & 0xf) << 4) | (c >> 2);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

/**
 * Handle format builtins (those starting with @).
 * Returns null if the builtin name is not a format builtin handled here.
 */
export function evalFormatBuiltin(
  value: QueryValue,
  name: string,
  maxDepth?: number,
  csvQuoteStrings = false,
): QueryValue[] | null {
  switch (name) {
    case "@base64": {
      const text = toFormatString(value, maxDepth);
      if (text === null) return [null];
      return [encodeBase64(text)];
    }

    case "@base64d": {
      const text = toFormatString(value, maxDepth);
      if (text === null) return [null];
      return [decodeBase64(text)];
    }

    case "@uri": {
      const text = toFormatString(value, maxDepth);
      if (text === null) return [null];
      // encodeURIComponent doesn't encode !'()*~ but jq encodes !'()*
      return [
        encodeURIComponent(text)
          .replace(/!/g, "%21")
          .replace(/'/g, "%27")
          .replace(/\(/g, "%28")
          .replace(/\)/g, "%29")
          .replace(/\*/g, "%2A"),
      ];
    }

    case "@urid": {
      const text = toFormatString(value, maxDepth);
      if (text === null) return [null];
      return [decodeURIComponent(text)];
    }

    case "@csv": {
      if (!Array.isArray(value)) return [null];
      const csvEscaped = value.map((v) => {
        if (v === null) return "";
        if (typeof v === "boolean") return v ? "true" : "false";
        if (typeof v === "number") return String(v);
        // Only quote strings that contain special characters (comma, quote, newline)
        const s = String(v);
        if (
          csvQuoteStrings ||
          s.includes(",") ||
          s.includes('"') ||
          s.includes("\n") ||
          s.includes("\r")
        ) {
          return `"${s.replace(/"/g, '""')}"`;
        }
        return s;
      });
      return [csvEscaped.join(",")];
    }

    case "@tsv": {
      if (!Array.isArray(value)) return [null];
      return [
        value
          .map((v) =>
            String(v ?? "")
              .replace(/\t/g, "\\t")
              .replace(/\n/g, "\\n"),
          )
          .join("\t"),
      ];
    }

    case "@json": {
      // Check depth to avoid V8 stack overflow during JSON.stringify
      const effectiveMaxDepth = maxDepth ?? DEFAULT_MAX_JQ_DEPTH;
      if (getValueDepth(value, effectiveMaxDepth + 1) > effectiveMaxDepth) {
        return [null];
      }
      return [JSON.stringify(value)];
    }

    case "@html": {
      const text = toFormatString(value, maxDepth);
      if (text === null) return [null];
      return [
        text
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/'/g, "&apos;")
          .replace(/"/g, "&quot;"),
      ];
    }

    case "@sh":
      return [formatSh(value)];

    case "@text": {
      const text = toFormatString(value, maxDepth);
      if (text === null) return [null];
      return [text];
    }

    default:
      return null;
  }
}

/**
 * Apply a format to one value interpolated into a format string
 * (`@base64 "id=\(.id)"`).
 */
export function formatInterpolated(
  value: QueryValue,
  name: string,
  maxDepth?: number,
  csvQuoteStrings = false,
): string {
  const direct = evalFormatBuiltin(value, name, maxDepth, csvQuoteStrings);
  if (direct === null) throw new Error(`${name} is not a valid format`);
  if (typeof direct[0] === "string") return direct[0];
  throw new Error(`${JSON.stringify(value)} cannot be ${name}-formatted`);
}
