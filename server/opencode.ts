import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type TaskStatus = "running" | "done" | "needs_input" | "error";
export type StatusResult = { status: TaskStatus; message?: string; question?: string };
export type Message = {
  type: string;
  text?: string;
  content?: Array<{ type: string; text?: string; name?: string; state?: { status?: string; error?: string } }>;
  finish?: string;
  error?: unknown;
};

export function parseModel(id: string): { providerID: string; modelID: string } {
  const i = id.indexOf("/");
  if (i < 0) throw new Error("model must be provider/model");
  return { providerID: id.slice(0, i), modelID: id.slice(i + 1) };
}

export function truncate(text: string, max = 4000): string {
  return text.length > max ? text.slice(0, max) + "\n…[truncated; use task_details]" : text;
}

export function deriveStatus(busy: boolean, messages: Message[]): StatusResult {
  if (busy || messages.at(-1)?.type === "user") return { status: "running" };
  const last = messages.findLast((m) => m.type === "assistant");
  if (!last) return { status: "running" };
  const text = (last.content ?? [])
    .filter((p) => p.type === "text" && p.text)
    .map((p) => p.text)
    .join("\n");
  if (last.error) {
    const err = JSON.stringify(last.error);
    return { status: "error", message: truncate(text ? `${err}\n${text}` : err) };
  }
  const finish = last.finish;
  if (!finish || finish === "tool-calls") return { status: "running" };
  if (finish === "length" || finish === "content-filter" || finish === "error")
    return { status: "error", message: truncate(text ? `finish: ${finish}\n${text}` : `finish: ${finish}`) };
  const q = text.match(/^QUESTION:(.*)$/gm)?.at(-1)?.slice("QUESTION:".length).trim();
  if (q !== undefined) return { status: "needs_input", question: q, message: truncate(text) };
  return { status: "done", message: truncate(text) };
}

// opencode v2 runs a background service on a random port with a generated
// password stored next to the CLI config. A custom URL can be given for tests
// or a remote server; its password comes from the environment.
let cached: { url: string; password?: string } | undefined;

export function baseUrl(): string {
  return cached?.url ?? process.env.FOREMAN_OPENCODE_URL ?? "http://127.0.0.1:4096";
}

export function serviceUrlFromStatus(stdout: string): string | undefined {
  return stdout.match(/https?:\/\/\S+/)?.[0];
}

const serviceJson = () => join(homedir(), ".config", "opencode", "service.json");

const runOpencode = (args: string[]) =>
  execFileSync("opencode", args, {
    encoding: "utf8",
    shell: process.platform === "win32",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "ignore"],
  });

const up = () =>
  fetch(baseUrl() + "/doc", { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);

export async function ensureServer(): Promise<void> {
  if (cached?.url && (await up())) return;
  const custom = process.env.FOREMAN_OPENCODE_URL;
  if (custom) {
    cached = { url: custom, password: process.env.FOREMAN_OPENCODE_PASSWORD };
    if (await up()) return;
    cached = undefined;
    throw new Error(`opencode not reachable at ${custom}`);
  }
  if (process.env.FOREMAN_NO_SPAWN) throw new Error(`opencode not reachable at ${baseUrl()}`);
  cached = undefined;
  try {
    runOpencode(["service", "start"]);
  } catch {}
  const out = runOpencode(["service", "status"]);
  const url = serviceUrlFromStatus(out);
  if (!url) throw new Error(`could not read the opencode service URL from: ${out.trim()}`);
  let password: string | undefined;
  try {
    password = JSON.parse(readFileSync(serviceJson(), "utf8")).password;
  } catch {}
  if (!password) throw new Error(`could not read the opencode service password at ${serviceJson()}`);
  cached = { url, password };
  if (!(await up())) {
    cached = undefined;
    throw new Error(`could not start the opencode service`);
  }
}

/** Test hook: forget the discovered URL/password. */
export function __resetTransportForTests(): void {
  cached = undefined;
}

export async function api<T>(method: string, path: string, opts: { body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (cached?.password) headers.authorization = "Basic " + Buffer.from(`opencode:${cached.password}`).toString("base64");
  const res = await fetch(baseUrl() + path, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`opencode ${method} ${path} → ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}
