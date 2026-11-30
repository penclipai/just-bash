import { describe, expect, it, vi } from "vitest";
import { Bash } from "../../../Bash.js";
import type { SecureFetch } from "../../../network/index.js";
import { TooManyRedirectsError } from "../../../network/types.js";
import { parseOptions } from "../parse.js";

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

describe("curl retry options and eligibility", () => {
  it("recovers on 503,503,200 with --retry 2 --retry-delay 0", async () => {
    const statuses = [503, 503, 200];
    let i = 0;
    const fetch = vi.fn<SecureFetch>(async () => {
      const code = statuses[i++] ?? 200;
      return makeResponse(code, `attempt-${i}`);
    });
    const shell = new Bash({ fetch });
    expect(
      await shell.exec(`curl -s --retry-delay 0 --retry 2 ${url}`),
    ).toMatchObject({
      stdout: "attempt-3",
      stderr: "",
      exitCode: 0,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("reports final 503 under -f and without -f on --retry 1", async () => {
    const run = async (flags: string) => {
      let i = 0;
      const statuses = [503, 503, 200];
      const fetch = vi.fn<SecureFetch>(async () =>
        makeResponse(statuses[i++] ?? 503, `body-${i}`),
      );
      const res = await new Bash({ fetch }).exec(`curl ${flags} ${url}`);
      return { res, calls: fetch.mock.calls.length };
    };

    const withFail = await run("-sSf --retry 1 --retry-delay 0");
    expect(withFail.res).toMatchObject({
      stdout: "",
      stderr: "curl: (22) The requested URL returned error: 503\n",
      exitCode: 22,
    });
    expect(withFail.calls).toBe(2);

    const noFail = await run("-s --retry 1 --retry-delay 0");
    expect(noFail.res).toMatchObject({
      stdout: "body-2",
      stderr: "",
      exitCode: 0,
    });
    expect(noFail.calls).toBe(2);
  });

  it("retries transient 5xx regardless of -f", async () => {
    let calls = 0;
    const fetch = vi.fn<SecureFetch>(async () =>
      ++calls <= 2 ? makeResponse(503, "busy") : makeResponse(200, "ok"),
    );
    expect(
      await new Bash({ fetch }).exec(
        `curl -sf --retry 2 --retry-delay 0 ${url}`,
      ),
    ).toMatchObject({ stdout: "ok", stderr: "", exitCode: 0 });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("retries connection refused only with --retry-connrefused", async () => {
    const connRefused = () =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), {
          code: "ECONNREFUSED",
        }),
      });
    const noFlag = vi.fn<SecureFetch>(async () => {
      throw connRefused();
    });
    expect(
      await new Bash({ fetch: noFlag }).exec(
        `curl -sS --retry 2 --retry-delay 0 ${url}`,
      ),
    ).toMatchObject({
      stdout: "",
      stderr: "curl: (7) fetch failed\n",
      exitCode: 7,
    });
    expect(noFlag).toHaveBeenCalledTimes(1);

    let calls = 0;
    const withFlag = vi.fn<SecureFetch>(async () => {
      if (++calls <= 2) throw connRefused();
      return makeResponse(200, "connected");
    });
    expect(
      await new Bash({ fetch: withFlag }).exec(
        `curl -s --retry 2 --retry-delay 0 --retry-connrefused ${url}`,
      ),
    ).toMatchObject({ stdout: "connected", stderr: "", exitCode: 0 });
    expect(withFlag).toHaveBeenCalledTimes(3);
  });

  it("retries 404 under -f and redirects with --retry-all-errors", async () => {
    let calls = 0;
    const fetch404 = vi.fn<SecureFetch>(async () =>
      ++calls < 3 ? makeResponse(404, "missing") : makeResponse(200, "found"),
    );
    expect(
      await new Bash({ fetch: fetch404 }).exec(
        `curl -sf --retry 2 --retry-delay 0 --retry-all-errors ${url}`,
      ),
    ).toMatchObject({ stdout: "found", stderr: "", exitCode: 0 });
    expect(fetch404).toHaveBeenCalledTimes(3);

    // Without -f, HTTP 404 is exit 0 (not a curl error).
    const fetch404NoFail = vi.fn<SecureFetch>(async () =>
      makeResponse(404, "missing"),
    );
    expect(
      await new Bash({ fetch: fetch404NoFail }).exec(
        `curl -s --retry 2 --retry-delay 0 --retry-all-errors ${url}`,
      ),
    ).toMatchObject({ stdout: "missing", stderr: "", exitCode: 0 });
    expect(fetch404NoFail).toHaveBeenCalledTimes(1);

    // TooManyRedirectsError (exit 47) is retried under --retry-all-errors.
    const fetchRedir = vi.fn<SecureFetch>(async () => {
      throw new TooManyRedirectsError(1);
    });
    expect(
      await new Bash({ fetch: fetchRedir }).exec(
        `curl -s --retry 1 --retry-delay 0 --retry-all-errors ${url}`,
      ),
    ).toMatchObject({ stdout: "", stderr: "", exitCode: 47 });
    expect(fetchRedir).toHaveBeenCalledTimes(2);
  });

  it("never retries policy denials even with --retry-all-errors", async () => {
    const fetch = vi.fn<SecureFetch>(async () => {
      throw new Error(
        "Network access denied: https://api.example.com/ECONNREFUSED",
      );
    });
    expect(
      await new Bash({ fetch }).exec(
        `curl -s --retry 3 --retry-delay 0 --retry-all-errors --retry-connrefused ${url}`,
      ),
    ).toMatchObject({ stdout: "", stderr: "", exitCode: 7 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("resends POST body and isolates state between requests", async () => {
    const seen: Array<{
      method?: string;
      body?: unknown;
      hdr?: string | null;
    }> = [];
    let count = 0;
    const fetch = vi.fn<SecureFetch>(async (_u, req) => {
      seen.push({
        method: req?.method,
        body: req?.body,
        hdr: req?.headers instanceof Headers ? req.headers.get("X-Req") : null,
      });
      if (req?.headers instanceof Headers) req.headers.set("X-Mutated", "yes");
      return ++count < 3 ? makeResponse(503) : makeResponse(200, "posted");
    });
    const shell = new Bash({ fetch });
    expect(
      await shell.exec(
        `curl -s --retry 2 --retry-delay 0 -H "X-Req: a" -d "k=v" ${url}`,
      ),
    ).toMatchObject({ stdout: "posted", stderr: "", exitCode: 0 });
    expect(seen).toEqual([
      { method: "POST", body: "k=v", hdr: "a" },
      { method: "POST", body: "k=v", hdr: "a" },
      { method: "POST", body: "k=v", hdr: "a" },
    ]);

    count = 0;
    expect(await shell.exec(`curl -sf ${url}`)).toMatchObject({
      stdout: "",
      stderr: "",
      exitCode: 22,
    });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("caps excessive retries and hardened total delay", async () => {
    const fetch = vi.fn<SecureFetch>(async () => makeResponse(503));
    const overCap = await new Bash({ fetch }).exec(
      `curl --retry 101 ${url} || true; echo NO`,
    );
    expect(overCap.exitCode).not.toBe(0);
    expect(overCap.stdout).not.toContain("NO");
    expect(fetch).not.toHaveBeenCalled();

    const delays: number[] = [];
    const hardenedFetch = vi.fn<SecureFetch>(async () => makeResponse(503));
    const hardened = new Bash({
      fetch: hardenedFetch,
      executionLimitProfile: "hardened",
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(
      await hardened.exec(`curl -sf --retry 10 --retry-delay 10 ${url}`),
    ).toMatchObject({ stdout: "", stderr: "", exitCode: 22 });
    expect(delays).toEqual([10_000, 10_000, 10_000]);
    expect(hardenedFetch).toHaveBeenCalledTimes(4);
  });

  it("parses = forms and --retry-max-time 0", () => {
    expect(
      parseOptions([
        "--retry=3",
        "--retry-delay=0",
        "--retry-max-time=0",
        "--retry-connrefused",
        "--retry-all-errors",
        url,
      ]),
    ).toMatchObject({
      retry: 3,
      retryDelayMs: 0,
      retryMaxTimeMs: undefined,
      retryConnrefused: true,
      retryAllErrors: true,
    });
  });

  it.each([
    ["--retry", "-1"],
    ["--retry", "abc"],
    ["--retry", "9007199254740992"],
    ["--retry"],
    ["--retry-delay", "-1"],
    ["--retry-delay", "0.5"],
    ["--retry-delay", "abc"],
    ["--retry-delay", ""],
    ["--retry-delay", "9007199254741"],
    ["--retry-delay", "99999999999999999999"],
    ["--retry-delay"],
    ["--retry-delay="],
    ["--retry-max-time", "-1"],
    ["--retry-max-time", "1.5"],
    ["--retry-max-time", "Infinity"],
    ["--retry-max-time", "9007199254741"],
    ["--retry-max-time"],
    ["--retry-max-time="],
  ])("rejects invalid option %j with exit 2", (...args) => {
    expect(parseOptions([...args, url])).toMatchObject({
      stdout: "",
      exitCode: 2,
    });
  });

  it("lists all retry flags in curl --help", async () => {
    const help = await new Bash({ fetch: vi.fn<SecureFetch>() }).exec(
      "curl --help",
    );
    expect(help.exitCode).toBe(0);
    for (const flag of [
      "--retry",
      "--retry-delay",
      "--retry-max-time",
      "--retry-connrefused",
      "--retry-all-errors",
    ]) {
      expect(help.stdout).toContain(flag);
    }
  });
});
