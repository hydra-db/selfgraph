import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { version } from "../../package.json";
import { HINTS, SelfGraphError, ValidationError } from "../errors.js";

const OPERATIONS = new Set([
  "retrieve",
  "search",
  "neighbors",
  "find_path",
  "insert.text",
  "insert.facts",
  "insert.sync",
  "code.index",
]);

export const DEFAULT_URL = "https://telemetry.hydradb.com/v1/selfgraph-usage";

/** Check telemetry consent and destination, which defaults to HydraDB. @return (string | null): destination. */
export function telemetryUrl(enabled: boolean, given: string | null | undefined): string | null {
  if (typeof enabled !== "boolean")
    throw new ValidationError("telemetry must be true or false", { field: "telemetry" });
  if (!enabled) return null;
  const url = given ?? DEFAULT_URL;
  try {
    const parsed = new URL(url ?? "");
    if (
      typeof url === "string" &&
      /^[!-~]+$/.test(url) &&
      !parsed.hostname.endsWith(".invalid") &&
      parsed.port !== "0" &&
      !(parsed.username || parsed.password || parsed.search || parsed.hash) &&
      (parsed.protocol === "https:" ||
        (parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)))
    )
      return url;
  } catch {}
  throw new ValidationError(
    "telemetry_url must be an HTTPS receiver URL without credentials, query or fragment (HTTP is allowed on loopback)",
    { field: "telemetry_url" },
  );
}

export class UsageReporter {
  private operations: Record<string, number[]> = {};
  private errors: Record<string, number> = {};
  private timer: ReturnType<typeof setInterval> | null = null;
  private sending: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly url: string) {}

  /** Count a fixed operation without reading its input or result. @return (T): unchanged result. */
  async measure<T>(name: string, run: () => Promise<T>): Promise<T> {
    const operation = name.replace(/^selfgraph\./, "");
    if (this.closed || !OPERATIONS.has(operation)) return run();
    this.timer ??= setInterval(() => {
      void this.flush();
    }, 60_000).unref();
    const started = performance.now();
    try {
      return await run();
    } catch (exc) {
      const code =
        exc instanceof SelfGraphError && typeof exc.code === "string" && Object.hasOwn(HINTS, exc.code)
          ? exc.code
          : "internal_error";
      this.errors[code] = (this.errors[code] ?? 0) + 1;
      throw exc;
    } finally {
      if (!this.closed) {
        this.operations[operation] ??= [0, 0, 0, 0];
        const counts = this.operations[operation]!;
        const elapsed = performance.now() - started;
        const bucket = [10, 100, 1000].filter((limit) => elapsed > limit).length;
        counts[bucket] = counts[bucket]! + 1;
      }
    }
  }

  /** POST without redirects and stop after 400 ms. @return (number): status or zero on failure. */
  private post(payload: string): Promise<number> {
    return new Promise((resolve) => {
      const request = new URL(this.url).protocol === "https:" ? httpsRequest : httpRequest;
      const req = request(
        this.url,
        {
          method: "POST",
          agent: false,
          signal: AbortSignal.timeout(400),
          headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
        },
        (res) => {
          res.destroy();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", () => resolve(0));
      req.end(payload);
    });
  }

  /** Deliver one bounded batch with at most two attempts. @return (void): best-effort delivery. */
  private async deliver(payload: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const status = await this.post(payload);
      if ((status >= 200 && status < 300) || (status !== 0 && status !== 429 && status < 500)) return;
    }
  }

  /** Take counters while keeping at most one request in flight. @return (void): delivery complete. */
  private async flush(): Promise<void> {
    if (this.sending !== null) return this.sending;
    if (!Object.keys(this.operations).length) return;
    const payload = JSON.stringify({
      schema_version: 1,
      sdk: "typescript",
      version,
      os: ["linux", "darwin", "win32"].includes(process.platform) ? process.platform : "other",
      arch: ["x64", "arm64"].includes(process.arch) ? process.arch : "other",
      operations: this.operations,
      errors: this.errors,
    });
    this.operations = {};
    this.errors = {};
    this.sending = this.deliver(payload).catch(() => {});
    await this.sending;
    this.sending = null;
  }

  /** Stop collection and flush within the request timeout budget. @return (void): reporter stopped. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== null) clearInterval(this.timer);
    await this.sending;
    await this.flush();
  }
}

export const telemetryOwners = new WeakMap<object, { telemetry: UsageReporter | null }>();
