import { utf8ByteLength } from "../../encoding.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";
import type { SecureFetchOptions } from "../../network/fetch.js";
import {
  type FetchResult,
  TooManyRedirectsError,
} from "../../network/types.js";
import { _Headers, _performanceNow } from "../../security/trusted-globals.js";
import { _clearTimeout, _setTimeout } from "../../timers.js";
import type { RuntimeCommandContext } from "../../types.js";
import type { CurlOptions } from "./types.js";

// @banned-pattern-ignore: per-transfer retry invariant further bounded by ctx.limits.maxLoopIterations
const MAX_CURL_RETRIES = 100;
// @banned-pattern-ignore: fixed curl 8.x 10-minute exponential backoff ceiling, not a tunable limit
const MAX_RETRY_BACKOFF_MS = 600_000;
// @banned-pattern-ignore: 1-hour total retry sleep invariant matching sleep.ts, further bounded by ctx.limits.maxExecutionTimeMs
const MAX_TOTAL_RETRY_DELAY_MS = 3_600_000;

const POLICY_ERROR_NAMES = new Set([
  "NetworkAccessDeniedError",
  "MethodNotAllowedError",
  "RedirectNotAllowedError",
  "ResponseTooLargeError",
]);

const CONNREFUSED_MESSAGE_RE =
  /^(?:connect )?ECONNREFUSED(?:\s|$)|^(?:Failed to connect[^:]*:\s*)?Connection refused[.!]?$/i;

/** Detect connection-refused errors across nested causes and AggregateError lists. */
function isConnectionRefused(error: Error): boolean {
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  let steps = 0;
  while (queue.length > 0 && steps < 32) {
    const node = queue.shift();
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    steps++;
    if ("code" in node && node.code === "ECONNREFUSED") return true;
    if (node instanceof Error && CONNREFUSED_MESSAGE_RE.test(node.message)) {
      return true;
    }
    if ("cause" in node && node.cause !== undefined) {
      queue.push(node.cause);
    }
    if ("errors" in node && Array.isArray(node.errors)) {
      for (const child of node.errors.slice(0, 16)) {
        queue.push(child);
      }
    }
  }
  return false;
}

/** Retry only recognizable transport failures; never policy/FS/resource errors. */
export function curlTransportFailure(
  error: unknown,
): "timeout" | "connrefused" | "network" | undefined {
  if (!(error instanceof Error)) return;
  if (POLICY_ERROR_NAMES.has(error.name)) return;
  if ("code" in error && error.code === "AUTOMA_NETWORK_TIMEOUT")
    return "timeout";
  if (error.name === "GuardedFetchError" && "code" in error) {
    if (error.code === "timeout") return "timeout";
    if (error.code === "network_error") {
      const cause = error.cause;
      if (
        cause instanceof Error &&
        (cause.name === "AbortError" || cause.name === "TimeoutError")
      ) {
        return "timeout";
      }
      return isConnectionRefused(error) ? "connrefused" : "network";
    }
    return;
  }
  if (error.name === "AbortError" || error.name === "TimeoutError")
    return "timeout";
  // A private RPC carries only the message. Match fixed native diagnostics,
  // never arbitrary policy text or URLs that happen to mention a timeout.
  if (
    /^(?:(?:The|This) operation was aborted(?: due to timeout)?|signal timed out)[.!]?$/i.test(
      error.message,
    )
  )
    return "timeout";
  if (isConnectionRefused(error)) return "connrefused";
  if (
    /^(?:Failed to fetch|fetch failed|Network request failed|NetworkError when attempting to fetch resource\.)$/i.test(
      error.message,
    )
  )
    return "network";
}

function check(ctx: RuntimeCommandContext): void {
  ctx.executionScope?.throwIfAborted("curl");
  ctx.signal?.throwIfAborted();
  ctx.executionScope?.consumeWork(1, "curl");
}

async function retryDelay(
  ms: number,
  ctx: RuntimeCommandContext,
): Promise<void> {
  check(ctx);
  if (ctx.sleep) {
    const sleepPromise = Promise.resolve(ctx.sleep(ms));
    if (ctx.signal) {
      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(ctx.signal?.reason);
        ctx.signal?.addEventListener("abort", onAbort, { once: true });
        if (ctx.signal?.aborted) reject(ctx.signal?.reason);
      });
      void sleepPromise.catch(() => undefined);
      try {
        await Promise.race([sleepPromise, abortPromise]);
      } finally {
        if (onAbort) ctx.signal.removeEventListener("abort", onAbort);
      }
    } else {
      await sleepPromise;
    }
    check(ctx);
    return;
  }
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      ctx.signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = _setTimeout(finish, ms);
    const abort = () => {
      _clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", abort);
      reject(ctx.signal?.reason);
    };
    ctx.signal?.addEventListener("abort", abort, { once: true });
    if (ctx.signal?.aborted) abort();
  });
  check(ctx);
}

/** Curl's default transient HTTP set; 501/505 and policy rejection do not retry. */
const retryStatuses = new Set([408, 429, 500, 502, 503, 504]);

function shouldRetryResponse(status: number, options: CurlOptions): boolean {
  if (retryStatuses.has(status)) return true;
  // Matches curl 8.x: --retry-all-errors retries non-transient HTTP 4xx/5xx
  // responses only when --fail (-f) treats them as curl errors.
  return options.retryAllErrors && options.failSilently && status >= 400;
}

function shouldRetryError(error: unknown, options: CurlOptions): boolean {
  const failure = curlTransportFailure(error);
  if (failure === "timeout") return true;
  if (failure === "connrefused") {
    return options.retryConnrefused || options.retryAllErrors;
  }
  if (failure === "network") return true;
  if (options.retryAllErrors && error instanceof TooManyRedirectsError) {
    return true;
  }
  return false;
}

function getHeaderCaseInsensitive(
  headers: Record<string, string>,
  lowerName: string,
): string | undefined {
  if (Object.hasOwn(headers, lowerName)) return headers[lowerName];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName) return value;
  }
  return undefined;
}

/** Parse RFC 9110 Retry-After (delay-seconds or HTTP-date) into milliseconds. */
function parseRetryAfterHeader(
  headers: Record<string, string>,
  nowMs: number,
): number | undefined {
  const raw = getHeaderCaseInsensitive(headers, "retry-after");
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  if (/[a-zA-Z]/.test(trimmed)) {
    const parsedMs = Date.parse(trimmed);
    if (!Number.isNaN(parsedMs)) {
      return Math.max(0, parsedMs - nowMs);
    }
  }
  return undefined;
}

function computeNextRetryDelayMs(params: {
  attempt: number;
  options: CurlOptions;
  retryAfterMs: number | undefined;
  elapsedMs: number;
  totalSleptMs: number;
  maxTotalDelayMs: number;
}): number | undefined {
  const {
    attempt,
    options,
    retryAfterMs,
    elapsedMs,
    totalSleptMs,
    maxTotalDelayMs,
  } = params;

  if (options.retryMaxTimeMs !== undefined) {
    if (elapsedMs >= options.retryMaxTimeMs) return undefined;
    if (
      retryAfterMs !== undefined &&
      elapsedMs + retryAfterMs > options.retryMaxTimeMs
    ) {
      return undefined;
    }
  }

  const baseDelayMs =
    options.retryDelayMs !== undefined
      ? options.retryDelayMs
      : Math.min(MAX_RETRY_BACKOFF_MS, 1000 * 2 ** Math.min(attempt, 10));

  const delayMs =
    retryAfterMs !== undefined
      ? Math.max(baseDelayMs, retryAfterMs)
      : baseDelayMs;

  if (!Number.isFinite(delayMs) || totalSleptMs + delayMs > maxTotalDelayMs) {
    return undefined;
  }
  return delayMs;
}

export async function transfer(
  url: string,
  request: SecureFetchOptions,
  options: CurlOptions,
  ctx: RuntimeCommandContext,
  onAttemptTime: (seconds: number) => void,
): Promise<{ result: FetchResult; timeTotal: number }> {
  const fetch = ctx.fetch;
  if (!fetch) throw new Error("curl fetch capability unavailable");
  const maxRetries = Math.min(ctx.limits.maxLoopIterations, MAX_CURL_RETRIES);
  if (ctx.executionScope) {
    ctx.executionScope.consumeLimited(
      "curl retries",
      options.retry,
      maxRetries,
      "curl",
    );
  } else if (options.retry > maxRetries) {
    throw new ExecutionLimitError(
      `curl: curl retries work limit exceeded (${maxRetries})`,
      "iterations",
    );
  }
  let inputBytes = 0;
  const consumeInput = (bytes: number) => {
    // Discarded responses and retransmitted payloads are still processed input.
    // In particular, --retry must not reset the execution-wide byte budget.
    ctx.executionScope?.consumeInput(bytes, "curl transfer");
    inputBytes += bytes;
    if (
      !Number.isSafeInteger(inputBytes) ||
      inputBytes > ctx.limits.maxInputBytes
    )
      throw new ExecutionLimitError(
        "curl: input size limit exceeded",
        "string_length",
      );
  };
  const requestBytes =
    typeof request.body === "string"
      ? utf8ByteLength(request.body)
      : (request.body?.byteLength ?? 0);
  const transferStartedAtMs = Date.now();
  const maxTotalDelayMs = Math.min(
    MAX_TOTAL_RETRY_DELAY_MS,
    ctx.limits.maxExecutionTimeMs,
  );
  let totalSleptMs = 0;

  for (let attempt = 0; ; attempt++) {
    check(ctx);
    consumeInput(requestBytes);
    const started = _performanceNow();
    let retryAfterMs: number | undefined;
    let lastResult: { result: FetchResult; timeTotal: number } | undefined;
    let lastError: unknown;
    let hasError = false;
    try {
      const result = await fetch(url, {
        ...request,
        headers:
          request.headers instanceof _Headers
            ? new _Headers(request.headers)
            : request.headers,
        // Fetch does not expose the connection phase. Both flags bound the
        // complete request, including body consumption, capped again by host.
        timeoutMs:
          options.connectTimeoutMs === undefined
            ? options.timeoutMs
            : options.timeoutMs === undefined
              ? options.connectTimeoutMs
              : Math.min(options.timeoutMs, options.connectTimeoutMs),
      });
      check(ctx);
      consumeInput(result.body.byteLength);
      if (result.cookieJar !== undefined)
        consumeInput(utf8ByteLength(result.cookieJar));
      const timeTotal = Math.max(0, _performanceNow() - started) / 1000;
      if (
        attempt >= options.retry ||
        !shouldRetryResponse(result.status, options)
      ) {
        return { result, timeTotal };
      }
      lastResult = { result, timeTotal };
      retryAfterMs = parseRetryAfterHeader(result.headers, Date.now());
    } catch (error) {
      check(ctx);
      rethrowFatalExecutionError(error);
      if (attempt >= options.retry || !shouldRetryError(error, options)) {
        throw error;
      }
      lastError = error;
      hasError = true;
    } finally {
      // curl's time_total is the last attempt, including failures; retry sleep
      // and local filesystem work do not belong to the transfer duration.
      onAttemptTime(Math.max(0, _performanceNow() - started) / 1000);
    }

    const nextDelayMs = computeNextRetryDelayMs({
      attempt,
      options,
      retryAfterMs,
      elapsedMs: Math.max(0, Date.now() - transferStartedAtMs, totalSleptMs),
      totalSleptMs,
      maxTotalDelayMs,
    });
    if (nextDelayMs === undefined) {
      if (hasError) throw lastError;
      if (lastResult) return lastResult;
      throw new Error("curl: unexpected retry state");
    }
    // Retry is explicitly requested; stop/timeout of the enclosing shell can
    // interrupt the delay. No retries are enabled by the host or by default.
    await retryDelay(nextDelayMs, ctx);
    totalSleptMs += nextDelayMs;
  }
}
