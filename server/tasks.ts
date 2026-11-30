import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { api, baseUrl, deriveStatus, parseModel } from "./opencode.ts";
import { createWorktree, discardWorktree, mergeWorktree } from "./git.ts";
import type { WorktreeInfo } from "./git.ts";
import type { Message, StatusResult } from "./opencode.ts";

const PREFIX = "[foreman] ";
const PREAMBLE =
  "You are a worker dispatched by a foreman (another AI) who cannot see your screen. Work autonomously to finish the task. If you are blocked by something genuinely unclear, stop and end your reply with a single line starting with `QUESTION:` followed by your question. If a command or tool is denied, do not retry it; mention it in your final reply. When you finish, reply with a concise summary: what you changed, files touched, how you verified it, and anything left undone. When working in a git worktree, commit your work before replying.";

const bashDeny = ["*git*push*", "*npm*publish*", "*sudo *", "*rm -rf /*", "*rm -rf ~*", "*rm -rf ..*", "*Remove-Item*-Recurse*"];

/** One stable opencode session id per repo and slot: w = write, r = review. */
export function stickySessionId(repoKey: string, slot: "w" | "r"): string {
  const hash = createHash("sha1").update(repoKey).digest("hex").slice(0, 16);
  return `ses_foreman${hash}${slot}`;
}

export type PermissionRule = { action: string; resource: string; effect: "allow" | "deny" };

export function permissions(readonly = false): PermissionRule[] {
  const rules: PermissionRule[] = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "question", resource: "*", effect: "deny" },
    { action: "external_directory", resource: "*", effect: "deny" },
    ...bashDeny.map((resource) => ({ action: "shell", resource, effect: "deny" as const })),
  ];
  if (readonly) rules.push({ action: "edit", resource: "*", effect: "deny" });
  return rules;
}

export type SessionInfo = {
  id: string;
  title: string;
  metadata?: Record<string, any>;
  location: { directory: string };
  time: { created: number };
};

const getSession = async (id: string): Promise<SessionInfo> =>
  (await api<{ data: SessionInfo }>("GET", `/api/session/${id}`)).data;

const createSession = async (body: Record<string, unknown>): Promise<SessionInfo> =>
  (await api<{ data: SessionInfo }>("POST", "/api/session", { body })).data;

const activeIds = async (): Promise<Set<string>> =>
  new Set(Object.keys((await api<{ data: Record<string, { type: string }> }>("GET", "/api/session/active")).data));

const messagesOf = async (id: string): Promise<Message[]> => {
  const r = await api<{ data: Message[] }>("GET", `/api/session/${id}/message?limit=100&order=desc`);
  return r.data.reverse();
};

const deleteSession = async (id: string): Promise<void> => {
  try {
    await api<void>("DELETE", `/api/session/${id}`);
  } catch (e: any) {
    if (!/→ 404:/.test(String(e?.message))) throw e;
  }
};

const modelBody = (model?: string) => {
  if (!model) return undefined;
  const { providerID, modelID } = parseModel(model);
  return { providerID, id: modelID };
};

export async function statusOf(id: string): Promise<StatusResult & { directory: string }> {
  const s = await getSession(id);
  const active = await activeIds();
  const messages = await messagesOf(id);
  return { ...deriveStatus(active.has(id), messages), directory: s.location.directory };
}

const fmt = (id: string, s: StatusResult) =>
  [`${id}: ${s.status}`, s.question && `question: ${s.question}`, s.message].filter(Boolean).join("\n");

export async function listModels(): Promise<string> {
  const [models, def] = await Promise.all([
    api<{ data: { providerID: string; modelID: string }[] }>("GET", "/api/model"),
    api<{ data: { providerID: string; modelID: string } }>("GET", "/api/model/default"),
  ]);
  const all = models.data
    .map(
      (m) =>
        `${m.providerID}/${m.modelID}${
          def.data.providerID === m.providerID && def.data.modelID === m.modelID ? " (default)" : ""
        }`,
    )
    .join("\n");
  // FOREMAN_MODELS: comma-separated provider/model ids the user picks from most often
  const fav = (process.env.FOREMAN_MODELS ?? "").split(",").map((m) => m.trim()).filter(Boolean);
  return fav.length ? `favorites:\n${fav.join("\n")}\n\nall:\n${all}` : all;
}

export async function startTask(a: {
  prompt: string;
  model?: string;
  directory?: string;
  title?: string;
  agent?: string;
  worktree?: boolean;
  readonly?: boolean;
}): Promise<string> {
  if (a.model) parseModel(a.model);
  if (a.readonly && a.worktree) throw new Error("readonly tasks cannot use a worktree");
  const title = a.title ?? a.prompt.slice(0, 50);
  const wt = a.worktree ? createWorktree(a.directory ?? process.cwd(), title) : undefined;
  try {
    const directory = wt?.worktree ?? a.directory ?? process.cwd();
    const s = await createSession({
      title: PREFIX + title,
      location: { directory },
      metadata: { foreman: true, ...wt },
      permissions: permissions(a.readonly),
      ...(a.model ? { model: modelBody(a.model) } : {}),
      ...(a.agent ? { agent: a.agent } : {}),
    });
    await api<void>("POST", `/api/session/${s.id}/prompt`, { body: { text: `${PREAMBLE}\n\n${a.prompt}` } });
    const out = [`task_id: ${s.id}`];
    if (wt) out.push(`branch: ${wt.branch}`, `base: ${wt.base}`, `worktree: ${wt.worktree}`);
    out.push(`watch: opencode ${directory} --session ${s.id}`, `web: ${baseUrl()}`);
    return out.join("\n");
  } catch (e) {
    if (wt) try { discardWorktree(wt) } catch {}
    throw e;
  }
}

export async function taskStatus(a: { task_id: string }): Promise<string> {
  return fmt(a.task_id, await statusOf(a.task_id));
}

export async function waitTask(a: { task_ids: string[]; timeout_sec?: number }): Promise<string> {
  const sec = Number(a.timeout_sec ?? 300);
  const deadline = Date.now() + (Number.isFinite(sec) ? Math.min(Math.max(sec, 0), 3600) : 300) * 1000;
  for (;;) {
    const all = await Promise.all(a.task_ids.map(async (id) => [id, await statusOf(id)] as const));
    const fin = all.filter(([, s]) => s.status !== "running");
    if (fin.length) return fin.map(([id, s]) => fmt(id, s)).join("\n\n");
    if (Date.now() >= deadline) return `still running: ${a.task_ids.join(", ")}`;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

export async function sendMessage(a: { task_id: string; message: string; model?: string }): Promise<string> {
  if (a.model) parseModel(a.model);
  await getSession(a.task_id);
  await api<void>("POST", `/api/session/${a.task_id}/prompt`, { body: { text: a.message } });
  return `sent to ${a.task_id}`;
}

const norm = (p: string) => resolve(p).toLowerCase();

export async function listTasks(a: { all?: boolean }): Promise<string> {
  const cwd = norm(process.cwd());
  const sessions = (await api<{ data: SessionInfo[] }>("GET", "/api/session?limit=100")).data.filter(
    (s) =>
      s.metadata?.foreman === true &&
      (a.all || norm(s.location?.directory ?? "") === cwd || (s.metadata.repo && norm(s.metadata.repo) === cwd)),
  );
  const rows = await Promise.all(
    sessions.map(async (s) => {
      const st = await statusOf(s.id).catch(() => ({ status: "error" }));
      return `${s.id}  ${st.status}  ${s.title}  ${s.location?.directory ?? ""}${s.metadata?.branch ? `  ${s.metadata.branch}` : ""}`;
    }),
  );
  return rows.join("\n") || "no tasks";
}

export async function cancelTask(a: { task_id: string }): Promise<string> {
  await getSession(a.task_id);
  await api<void>("POST", `/api/session/${a.task_id}/interrupt`);
  return `cancelled ${a.task_id}`;
}

export async function taskDetails(a: { task_id: string }): Promise<string> {
  const msgs = await messagesOf(a.task_id);
  const out = msgs.flatMap((m) => {
    if (m.type === "user") return [`[user]\n${m.text ?? ""}`];
    if (m.type !== "assistant") return [];
    const lines = (m.content ?? []).flatMap((p) => {
      if (p.type === "text" && p.text) return [p.text];
      if (p.type !== "tool") return [];
      const err = p.state?.error;
      const errText =
        err === undefined || err === null || err === ""
          ? ""
          : typeof err === "string"
            ? err
            : ((err as { message?: string }).message ?? JSON.stringify(err));
      return [`tool: ${p.name} ${p.state?.status}${errText ? " " + errText : ""}`];
    });
    return [`[assistant]\n${lines.join("\n")}`];
  });
  const diff = await api<{ data: { file: string }[] }>("GET", `/api/session/${a.task_id}/diff`).catch(() => ({ data: [] }));
  out.push(`files changed:\n${diff.data.map((d) => d.file).join("\n") || "(none)"}`);
  return out.join("\n\n").slice(0, 20000);
}

export async function finishTask(a: { task_id: string; action: "merge" | "discard" }): Promise<string> {
  const { metadata } = await getSession(a.task_id);
  if (!metadata?.worktree) throw new Error("task has no worktree");
  if ((await statusOf(a.task_id)).status === "running") throw new Error("task is still running");
  const info = metadata as WorktreeInfo;
  if (a.action === "merge") return mergeWorktree(info);
  if (a.action === "discard") return discardWorktree(info);
  throw new Error(`action must be merge or discard`);
}

export const handlers: Record<string, (args: any) => Promise<string>> = {
  list_models: listModels,
  start_task: startTask,
  task_status: taskStatus,
  wait_task: waitTask,
  send_message: sendMessage,
  list_tasks: listTasks,
  cancel_task: cancelTask,
  task_details: taskDetails,
  finish_task: finishTask,
};
