import { execFile } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, vi } from "vitest";
import { newRun } from "../server/engine";
import { loadPlaybooks } from "../server/loader";
import { Runtime } from "../server/runtime";
import { RunStore } from "../server/store";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
export const HOST = { serverId: "srv_gpu", cwd: "/home/me/repo" };
const temps: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const DEFAULTS = `tiers:
  gpu: { provider: claude, model: claude-opus-5-5, mode: bypassPermissions, host: { serverId: srv_gpu, cwd: /home/me/repo } }
  here: { provider: claude, model: claude-haiku-5-5 }
`;
export const playbook = (options: { tier?: string; retries?: number; mode?: string; head?: string } = {}) => `
title: Release
${options.head ? `${options.head}\n` : ""}${options.mode ? `manager: { mode: ${options.mode} }\n` : ""}steps:
  - id: work
    retries: ${options.retries ?? 1}
    role: { name: implementer, agent: { tier: ${options.tier ?? "gpu"} }, prompt: "Work in {{ worktree }}" }
    outputs: { branch: {} }
`;
export const block = (value: unknown) => "Done.\n```json\n" + JSON.stringify(value) + "\n```";
/** What the run keeps of `RESULT`. */
export const REPORT = { outcome: "success", summary: "Pushed feat/x", outputs: { branch: "feat/x" } };
export const RESULT = { ...REPORT, branch: "feat/x" };

type Item = { item: { type: string; text: string } };
type Status = "idle" | "error" | "permission" | "timeout";
export interface PermissionRequest { id: string; name: string; kind: string; input?: unknown }
export interface PermissionAnswer { agentId: string; requestId: string; behavior: string; message?: string }
interface FakeAgent { pending: PermissionRequest[]; id: string; options?: Record<string, unknown>; status: string; archivedAt: string | null; entries: Item[]; sent: string[]; reloads: number; finish: Array<(status: Status) => void>; ended: Status[] }

/** One daemon. A turn runs from `send` until the test ends it with `end`. */
export function fakeDaemon(name: string) {
  const agents = new Map<string, FakeAgent>();
  /** `dropAnswers`: permission answers are sent and never arrive, as on a link that just died. `ignoreStops`: a host too slow to stop its agent yet. */
  const state = { down: null as string | null, openError: null as string | null, dropAnswers: false, ignoreStops: false, originUrl: null as string | null, onRefresh: null as (() => Promise<void>) | null };
  const answers: PermissionAnswer[] = [];
  const opened: unknown[] = [];
  const guard = () => {
    if (state.down) throw new Error(state.down);
  };
  const add = (id: string, options?: Record<string, unknown>): FakeAgent => {
    const agent: FakeAgent = { id, pending: [], status: "idle", archivedAt: null, entries: [], sent: [], reloads: 0, finish: [], ended: [], ...(options ? { options } : {}) };
    agents.set(id, agent);
    return agent;
  };
  const ref = (id: string) => ({
    id,
    refresh: async () => {
      await state.onRefresh?.();
      guard();
      const agent = agents.get(id);
      return agent ? { agent: { id, status: agent.status, archivedAt: agent.archivedAt, provider: "claude", model: null, workspaceId: "ws", pendingPermissions: [...agent.pending] } } : null;
    },
    send: async (text: string) => {
      guard();
      const agent = agents.get(id)!;
      agent.sent.push(text);
      agent.entries.push({ item: { type: "user_message", text } });
      agent.status = "running";
    },
    waitForFinish: (): Promise<{ status: Status }> => {
      const agent = agents.get(id)!;
      const ended = agent.ended.shift();
      if (ended) return Promise.resolve({ status: ended });
      if (state.down) return Promise.reject(new Error(state.down));
      if (agent.pending.length > 0) return Promise.resolve({ status: "permission" });
      if (agent.status === "idle") return Promise.resolve({ status: "idle" });
      return new Promise((resolve, reject) => agent.finish.push((status) => (state.down ? reject(new Error(state.down)) : resolve({ status }))));
    },
    reload: async () => {
      guard();
      if (state.ignoreStops) return;
      const agent = agents.get(id)!;
      agent.reloads += 1;
      agent.status = "idle";
    },
    respondToPermission: async ({ requestId, response }: { requestId: string; response: { behavior: string; message?: string } }) => {
      guard();
      answers.push({ agentId: id, requestId, ...response });
      if (state.dropAnswers) return;
      const agent = agents.get(id)!;
      agent.pending = agent.pending.filter((request) => request.id !== requestId);
    },
    archive: async () => {
      guard();
      if (state.ignoreStops) return;
      agents.get(id)!.archivedAt = "now";
    },
    timeline: { refetch: async () => (guard(), { entries: agents.get(id)!.entries, hasOlder: false, startCursor: null }) },
  });
  const create = vi.fn(async (options: Record<string, unknown>) => {
    guard();
    const agent = add(`${name}-${agents.size + 1}`, options);
    return { id: agent.id, send: ref(agent.id).send };
  });
  const api = {
    dispose: async () => {
      for (const agent of agents.values()) for (const finish of agent.finish.splice(0)) finish("timeout");
    },
    agents: { ref, list: async () => ({ entries: [] }) },
    workspaces: {
      ref: (id: string) => ({ refresh: async () => ({ id, ...(state.originUrl ? { gitRuntime: { remoteUrl: state.originUrl } } : {}) }), agents: { create } }),
      open: async (input: unknown) => {
        guard();
        if (state.openError) throw new Error(state.openError);
        opened.push(input);
        return { id: "remote-ws", agents: { create } };
      },
    },
    providers: {
      listModes: async () => ({ modes: [{ id: "bypassPermissions" }] }),
      listModels: async (provider: string) => ({ provider, models: [{ id: name === "remote" ? "remote-only" : "local-only" }] }),
    },
  };
  /** Ends the agent's turn: its answer, then what waitForFinish returns. */
  const end = (id: string, text: string | null, status: Status = "idle") => {
    const agent = agents.get(id)!;
    if (text !== null) agent.entries.push({ item: { type: "assistant_message", text } });
    if (status !== "permission" && status !== "timeout") agent.status = "idle";
    const waiting = agent.finish.splice(0);
    if (waiting.length === 0) agent.ended.push(status);
    for (const finish of waiting) finish(status);
  };
  /** The agent stops its turn on a permission request. */
  const ask = (id: string, request: PermissionRequest) => {
    const agent = agents.get(id)!;
    agent.pending.push(request);
    for (const finish of agent.finish.splice(0)) finish("permission");
  };
  const drop = (reason: string) => {
    state.down = reason;
    for (const agent of agents.values()) for (const finish of agent.finish.splice(0)) finish("error");
  };
  return { api, agents, answers, state, opened, create, add, ask, end, drop };
}

export async function setup(options: { source?: string; autoStart?: boolean; reachable?: boolean; /** Gives the run's checkout an `origin`, with these branches. */ branches?: string[] } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "step-host-run-"));
  temps.push(dir);
  const git = async (cwd: string, ...args: string[]) => void (await promisify(execFile)("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd }));
  const push = (branch: string) => git(dir, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  const origin = path.join(dir, "origin.git");
  if (options.branches) {
    await git(dir, "init", "-q");
    await git(dir, "commit", "-q", "--allow-empty", "-m", "one");
    await git(dir, "init", "-q", "--bare", origin);
    await git(dir, "remote", "add", "origin", origin);
    for (const branch of options.branches) await push(branch);
  }
  const root = path.join(dir, ".paseo/playbooks");
  await mkdir(path.join(root, "defaults"), { recursive: true });
  await cp(path.join(EXAMPLES, ".paseo/plugins/playbooks/roles"), path.join(root, "roles"), { recursive: true });
  await writeFile(path.join(root, "defaults/main.yaml"), DEFAULTS);
  await writeFile(path.join(root, "release.yaml"), options.source ?? playbook());
  const entry = (await loadPlaybooks(dir)).entries.find((candidate) => candidate.id === "release")!;
  expect(entry.errors).toEqual([]);
  const store = new RunStore(path.join(dir, "runs"));
  await store.init();
  const managerless = entry.playbook!.managerMode === "none";
  await store.create(newRun({ id: "run_x", playbook: entry.playbook!, workspaceId: "ws", workspaceDir: dir, projectId: "p", branch: null, managerAgentId: managerless ? "" : "m", inputs: {}, now: new Date().toISOString() }));
  const local = fakeDaemon("local");
  const remote = fakeDaemon("remote");
  local.add("m");
  const listHosts = vi.fn(async () => ({ self: { serverId: "srv_local" }, hosts: [] }));
  const client = vi.fn(async (serverId: string) => {
    if (options.reachable === false) throw new Error(`Host ${serverId} is offline`);
    // Like the SDK's: once closed, a client takes no new wait.
    let closed = false;
    const ref = (id: string) => {
      const agent = remote.api.agents.ref(id);
      return { ...agent, waitForFinish: () => (closed ? Promise.reject(new Error("Paseo API is disposed")) : agent.waitForFinish()) };
    };
    return {
      ...remote.api,
      agents: { ...remote.api.agents, ref },
      dispose: async () => {
        closed = true;
        await remote.api.dispose();
      },
    };
  });
  const paseo = { ...local.api, hosts: { client, list: listHosts } };
  const open = async (runs = store) => {
    const runtime = new Runtime(runs, { autoStartAgents: options.autoStart ?? false, remoteRetryMs: 1, pollMs: 60_000 });
    runtimes.push(runtime);
    await runtime.attach(paseo as never);
    return runtime;
  };
  /** Loads the run file again after `edit`, as a plugin that starts on a file another version wrote. */
  const reopen = async (edit: (saved: { playbook: { permissions?: unknown } }) => void) => {
    const file = path.join(dir, "runs", "run_x.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    edit(saved);
    await writeFile(file, JSON.stringify(saved));
    const next = new RunStore(path.join(dir, "runs"));
    await next.init();
    return { store: next, runtime: await open(next) };
  };
  const step = () => store.get("run_x")!.steps.work!;
  const settled = (status: string) => vi.waitFor(() => expect(step().status).toBe(status));
  return { store, origin, push, local, remote, client, listHosts, open, reopen, runtime: await open(), step, settled };
}
export const history = (store: RunStore, type: string) => store.get("run_x")!.history.filter((event) => event.type === type).map((event) => event.detail);
