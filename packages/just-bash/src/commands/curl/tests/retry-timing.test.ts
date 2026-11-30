import { describe, expect, it, vi } from "vitest";
import { Bash } from "../../../Bash.js";
import type { SecureFetch } from "../../../network/index.js";
import "../curl.js";

const url = "https://api.example.com/resource";
const makeResponse = (
  status: number,
  body = `status:${status}`,
  headers: Record<string, string> = Object.create(null),
) => ({
  status,
  statusText: status === 200 ? "OK" : "Error",
  headers,
  body: new TextEncoder().encode(body),
  url,
});

const FAKE_TIMERS_OPTS = {
  toFake: ["setTimeout", "clearTimeout", "Date"] as const,
};

function createTrackedSleep(delays: number[]) {
  let notifySleep: (() => void) | undefined;
  return {
    waitForSleep: () =>
      new Promise<void>((resolve) => {
        notifySleep = resolve;
      }),
    sleep: (ms: number): Promise<void> => {
      delays.push(ms);
      return new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
        const notify = notifySleep;
        notifySleep = undefined;
        notify?.();
      });
    },
  };
}

describe("curl retry delays, max-time, and cancellation", () => {
  it("honors exponential backoff and 10m cap with fake timers", async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS_OPTS.toFake] });
    try {
      const delays: number[] = [];
      const tracker = createTrackedSleep(delays);
      const fetch = vi.fn<SecureFetch>(async () => makeResponse(503));
      const shell = new Bash({
        defenseInDepth: false,
        fetch,
        sleep: tracker.sleep,
      });

      const sleep1 = tracker.waitForSleep();
      const pending = shell.exec(`curl -s --retry 11 ${url}`);
      await sleep1;
      await vi.advanceTimersByTimeAsync(999);
      expect(fetch).toHaveBeenCalledTimes(1);

      const sleep2 = tracker.waitForSleep();
      await vi.advanceTimersByTimeAsync(1);
      await sleep2;
      expect(fetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1999);
      expect(fetch).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1);
      await vi.runAllTimersAsync();
      expect((await pending).exitCode).toBe(0);
      expect(delays).toEqual([
        1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000,
        512_000, 600_000,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors fixed --retry-delay and --retry-max-time", async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS_OPTS.toFake] });
    try {
      const delays: number[] = [];
      const tracker = createTrackedSleep(delays);
      const fetch = vi.fn<SecureFetch>(async () => makeResponse(503));
      const shell = new Bash({
        defenseInDepth: false,
        fetch,
        sleep: tracker.sleep,
      });

      const sleep1 = tracker.waitForSleep();
      const pending = shell.exec(
        `curl -sf --retry 5 --retry-delay 2 --retry-max-time 4 ${url}`,
      );
      await sleep1;
      await vi.advanceTimersByTimeAsync(1999);
      expect(fetch).toHaveBeenCalledTimes(1);

      const sleep2 = tracker.waitForSleep();
      await vi.advanceTimersByTimeAsync(1);
      await sleep2;
      expect(fetch).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(2000);
      expect(await pending).toMatchObject({
        stdout: "",
        stderr: "",
        exitCode: 22,
      });
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(delays).toEqual([2_000, 2_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors Retry-After seconds, HTTP-date, and bounds", async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS_OPTS.toFake] });
    vi.setSystemTime(new Date("2026-11-30T12:00:00Z"));
    try {
      const delays: number[] = [];
      const tracker = createTrackedSleep(delays);
      let call = 0;
      const fetch = vi.fn<SecureFetch>(async () => {
        call++;
        if (call === 1) {
          return makeResponse(429, "slow", { "Retry-After": "3" });
        }
        if (call === 2) {
          return makeResponse(503, "date", {
            "retry-after": "Mon, 30 Nov 2026 12:00:08 GMT",
          });
        }
        if (call === 3) {
          // Invalid Retry-After and prototype keys fall back safely to --retry-delay.
          const headers = Object.create(null) as Record<string, string>;
          Object.defineProperty(headers, "constructor", {
            value: "ignored",
            enumerable: true,
          });
          Object.defineProperty(headers, "__proto__", {
            value: "ignored",
            enumerable: true,
          });
          headers["retry-after"] = "-5";
          return makeResponse(503, "bad-ra", headers);
        }
        return makeResponse(200, "done");
      });
      const shell = new Bash({
        defenseInDepth: false,
        fetch,
        sleep: tracker.sleep,
      });

      const sleep1 = tracker.waitForSleep();
      const pending = shell.exec(`curl -s --retry 3 --retry-delay 1 ${url}`);
      await sleep1;
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject({
        stdout: "done",
        stderr: "",
        exitCode: 0,
      });
      expect(delays).toEqual([3_000, 5_000, 1_000]);
      expect(Object.hasOwn(Object.prototype, "ignored")).toBe(false);

      // Retry-After exceeding --retry-max-time stops immediately.
      const cappedDelays: number[] = [];
      const cappedTracker = createTrackedSleep(cappedDelays);
      const cappedFetch = vi.fn<SecureFetch>(async () =>
        makeResponse(503, "busy", { "retry-after": "10" }),
      );
      const cappedShell = new Bash({
        defenseInDepth: false,
        fetch: cappedFetch,
        sleep: cappedTracker.sleep,
      });
      expect(
        await cappedShell.exec(`curl -sf --retry 2 --retry-max-time 5 ${url}`),
      ).toMatchObject({ stdout: "", stderr: "", exitCode: 22 });
      expect(cappedFetch).toHaveBeenCalledTimes(1);
      expect(cappedDelays).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops during backoff on abort or enclosing timeout", async () => {
    const controller = new AbortController();
    const fetch = vi.fn<SecureFetch>(async () => {
      setTimeout(() => controller.abort(), 10);
      return makeResponse(503);
    });
    const shell = new Bash({
      fetch,
      sleep: () => new Promise<void>(() => {}),
    });
    const aborted = await shell.exec(
      `curl -s --retry 5 --retry-delay 10 ${url}; echo AFTER`,
      { signal: controller.signal },
    );
    expect(aborted.exitCode).not.toBe(0);
    expect(aborted.stdout).not.toContain("AFTER");
    expect(fetch).toHaveBeenCalledTimes(1);

    const timedFetch = vi.fn<SecureFetch>(async () => makeResponse(503));
    const timedOut = await new Bash({ fetch: timedFetch }).exec(
      `timeout 0.03 curl -s --retry 5 --retry-delay 5 ${url}`,
    );
    expect(timedOut).toMatchObject({ stdout: "", stderr: "", exitCode: 124 });
    expect(timedFetch).toHaveBeenCalledTimes(1);
  });
});
