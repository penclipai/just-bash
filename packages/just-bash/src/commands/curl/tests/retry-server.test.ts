import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Bash } from "../../../Bash.js";

const hits = new Map<string, number>();
const bodies = new Map<string, string[]>();
let server: Server;
let base = "";
let closedBase = "";
let closedLocalhostBase = "";

beforeAll(async () => {
  const closed = createNetServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const closedAddr = closed.address();
  if (!closedAddr || typeof closedAddr === "string") {
    throw new Error("ephemeral port unavailable");
  }
  closedBase = `http://127.0.0.1:${closedAddr.port}`;
  closedLocalhostBase = `http://localhost:${closedAddr.port}`;
  await new Promise<void>((resolve) => closed.close(() => resolve()));

  server = createServer((req, res) => {
    const path = req.url ?? "/";
    const attempt = (hits.get(path) ?? 0) + 1;
    hits.set(path, attempt);
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      const list = bodies.get(path) ?? [];
      list.push(raw);
      bodies.set(path, list);

      if (path === "/flaky-503") {
        const status = attempt <= 2 ? 503 : 200;
        res.writeHead(status, { "Content-Type": "text/plain" });
        res.end(status === 200 ? "recovered" : `err-${attempt}`);
      } else if (path === "/post-503") {
        const status = attempt === 1 ? 503 : 200;
        res.writeHead(status, { "Content-Type": "text/plain" });
        res.end(`attempt=${attempt};body=${raw}`);
      } else if (path === "/flaky-404") {
        const status = attempt <= 2 ? 404 : 200;
        res.writeHead(status, { "Content-Type": "text/plain" });
        res.end(status === 200 ? "appeared" : `missing-${attempt}`);
      } else if (path === "/slow-503") {
        const timer = setTimeout(() => {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end(`slow-${attempt}`);
        }, 120);
        res.on("close", () => clearTimeout(timer));
      } else if (path === "/retry-after") {
        const status = attempt === 1 ? 503 : 200;
        res.writeHead(
          status,
          status === 503
            ? { "Content-Type": "text/plain", "Retry-After": "1" }
            : { "Content-Type": "text/plain" },
        );
        res.end(status === 200 ? "after-wait" : "wait");
      } else {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("HTTP fixture unavailable");
  }
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  hits.clear();
  bodies.clear();
});

function createShell(sleep?: (ms: number) => Promise<void>) {
  return new Bash({
    defenseInDepth: false,
    sleep,
    network: {
      allowedUrlPrefixes: [base, closedBase, closedLocalhostBase],
      allowedMethods: ["GET", "HEAD", "POST"],
    },
  });
}

describe("curl retry against local HTTP server", () => {
  it("recovers on 503,503,200 with --retry 2 --retry-delay 0", async () => {
    const res = await createShell().exec(
      `curl -s --retry 2 --retry-delay 0 ${base}/flaky-503`,
    );
    expect(res).toMatchObject({ stdout: "recovered", stderr: "", exitCode: 0 });
    expect(hits.get("/flaky-503")).toBe(3);
  });

  it("stops on final 503 with --retry 1 under -f and without -f", async () => {
    const withFail = await createShell().exec(
      `curl -sf --retry 1 --retry-delay 0 ${base}/flaky-503`,
    );
    expect(withFail).toMatchObject({ stdout: "", stderr: "", exitCode: 22 });
    expect(hits.get("/flaky-503")).toBe(2);

    hits.clear();
    const withoutFail = await createShell().exec(
      `curl -s --retry 1 --retry-delay 0 ${base}/flaky-503`,
    );
    expect(withoutFail).toMatchObject({
      stdout: "err-2",
      stderr: "",
      exitCode: 0,
    });
    expect(hits.get("/flaky-503")).toBe(2);
  });

  it("resends POST -d body identically across local retries", async () => {
    const res = await createShell().exec(
      `curl -s --retry 2 --retry-delay 0 -d 'item=42&ok=1' ${base}/post-503`,
    );
    expect(res).toMatchObject({
      stdout: "attempt=2;body=item=42&ok=1",
      stderr: "",
      exitCode: 0,
    });
    expect(bodies.get("/post-503")).toEqual(["item=42&ok=1", "item=42&ok=1"]);
  });

  it("retries real ECONNREFUSED only when opted in", async () => {
    for (const target of [closedBase, closedLocalhostBase]) {
      const sleptNoFlag: number[] = [];
      const noFlag = await createShell(async (ms) => {
        sleptNoFlag.push(ms);
      }).exec(`curl -s --retry 2 --retry-delay 0 ${target}/down`);
      expect(noFlag).toMatchObject({ stdout: "", stderr: "", exitCode: 7 });
      expect(sleptNoFlag).toEqual([]);

      const sleptConnrefused: number[] = [];
      const withFlag = await createShell(async (ms) => {
        sleptConnrefused.push(ms);
      }).exec(
        `curl -s --retry 2 --retry-delay 0 --retry-connrefused ${target}/down`,
      );
      expect(withFlag).toMatchObject({ stdout: "", stderr: "", exitCode: 7 });
      expect(sleptConnrefused).toEqual([0, 0]);
    }

    const sleptAll: number[] = [];
    const withAll = await createShell(async (ms) => {
      sleptAll.push(ms);
    }).exec(
      `curl -s --retry 2 --retry-delay 0 --retry-all-errors ${closedBase}/down`,
    );
    expect(withAll).toMatchObject({ stdout: "", stderr: "", exitCode: 7 });
    expect(sleptAll).toEqual([0, 0]);
  });

  it("retries 404 with -f --retry-all-errors on local server", async () => {
    const res = await createShell().exec(
      `curl -sf --retry 2 --retry-delay 0 --retry-all-errors ${base}/flaky-404`,
    );
    expect(res).toMatchObject({ stdout: "appeared", stderr: "", exitCode: 0 });
    expect(hits.get("/flaky-404")).toBe(3);
  });

  it("stops early on --retry-max-time and honors Retry-After", async () => {
    const delays: number[] = [];
    const capped = await createShell(async (ms) => {
      delays.push(ms);
    }).exec(
      `curl -sf --retry 5 --retry-delay 1 --retry-max-time 2 ${base}/slow-503`,
    );
    expect(capped).toMatchObject({ stdout: "", stderr: "", exitCode: 22 });
    expect(hits.get("/slow-503")).toBe(3);
    expect(delays).toEqual([1_000, 1_000]);

    const raDelays: number[] = [];
    const ra = await createShell(async (ms) => {
      raDelays.push(ms);
    }).exec(`curl -s --retry 1 --retry-delay 0 ${base}/retry-after`);
    expect(ra).toMatchObject({
      stdout: "after-wait",
      stderr: "",
      exitCode: 0,
    });
    expect(raDelays).toEqual([1_000]);
  });
});
