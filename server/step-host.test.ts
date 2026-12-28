import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newRun, restartRun as engineRestart } from "./engine";
import { loadPlaybooks } from "./loader";
import { Runtime } from "./runtime";
import { RunStore } from "./store";
import { runFull } from "./tools";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
const HOST = { serverId: "srv_gpu", cwd: "/home/me/repo" };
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
const playbook = (options: { tier?: string; retries?: number; mode?: string } = {}) => `
title: Release
${options.mode ? `manager: { mode: ${options.mode} }\n` : ""}steps:
  - id: work
    retries: ${options.retries ?? 1}
    role: { name: implementer, agent: { tier: ${options.tier ?? "gpu"} }, prompt: "Work in {{ worktree }}" }
    outputs: { branch: {} }
`;
const block = (value: unknown) => "Done.\n```json\n" + JSON.stringify(value) + "\n```";
const RESULT = { outcome: "success", summary: "Pushed feat/x", outputs: { branch: "feat/x" } };

type Item = { item: { type: string; text: string } };
type Status = "idle" | "error" | "permission" | "timeout";
interface FakeAgent { id: string; options?: Record<string, unknown>; status: string; archivedAt: string | null; entries: Item[]; sent: string[]; reloads: number; finish: Array<(status: Status) => void>; ended: Status[] }

/** One daemon. A turn runs from `send` until the test ends it with `end`. */
function fakeDaemon(name: string) {
  const agents = new Map<string, FakeAgent>();
  const state = { down: null as string | null, openError: null as string | null };
  const opened: unknown[] = [];
  const guard = () => {
    if (state.down) throw new Error(state.down);
  };
  const add = (id: string, options?: Record<string, unknown>): FakeAgent => {
    const agent: FakeAgent = { id, status: "idle", archivedAt: null, entries: [], sent: [], reloads: 0, finish: [], ended: [], ...(options ? { options } : {}) };
    agents.set(id, agent);
    return agent;
  };
  const ref = (id: string) => ({
    id,
    refresh: async () => {
      guard();
      const agent = agents.get(id);
      return agent ? { agent: { id, status: agent.status, archivedAt: agent.archivedAt, provider: "claude", model: null, workspaceId: "ws" } } : null;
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
      if (agent.status === "idle") return Promise.resolve({ status: "idle" });
      return new Promise((resolve, reject) => agent.finish.push((status) => (state.down ? reject(new Error(state.down)) : resolve({ status }))));
    },
    reload: async () => {
      guard();
      const agent = agents.get(id)!;
      agent.reloads += 1;
      agent.status = "idle";
    },
    archive: async () => {
      guard();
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
      ref: (id: string) => ({ refresh: async () => ({ id }), agents: { create } }),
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
  const drop = (reason: string) => {
    state.down = reason;
    for (const agent of agents.values()) for (const finish of agent.finish.splice(0)) finish("error");
  };
  return { api, agents, state, opened, create, add, end, drop };
}

async function setup(options: { source?: string; autoStart?: boolean; reachable?: boolean } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "step-host-run-"));
  temps.push(dir);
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
  const paseo = { ...local.api, hosts: { client, list: async () => ({ self: { serverId: "srv_local" }, hosts: [] }) } };
  const open = async () => {
    const runtime = new Runtime(store, { autoStartAgents: options.autoStart ?? false, remoteRetryMs: 1 });
    runtimes.push(runtime);
    await runtime.attach(paseo as never);
    return runtime;
  };
  const step = () => store.get("run_x")!.steps.work!;
  const settled = (status: string) => vi.waitFor(() => expect(step().status).toBe(status));
  return { store, local, remote, client, open, runtime: await open(), step, settled };
}
const history = (store: RunStore, type: string) => store.get("run_x")!.history.filter((event) => event.type === type).map((event) => event.detail);

describe("a step on another host", () => {
  it("creates its agent there, on the cwd, labeled and with no parent", async () => {
    const { runtime, local, remote, client, step } = await setup();
    const started = await runtime.startStep("m", "run_x", "work", "Ship it");
    expect(started).toEqual({ agentId: "remote-1", attempt: 1, target: "claude/claude-opus-5-5" });
    expect(client).toHaveBeenCalledWith("srv_gpu");
    expect(remote.opened).toEqual([{ cwd: HOST.cwd }]);
    expect(local.create).not.toHaveBeenCalled();
    const created = remote.create.mock.calls[0]![0] as { config: { provider: string; modeId: string; options?: unknown; systemPrompt: string }; labels: unknown };
    expect(created).not.toHaveProperty("parent");
    expect(created.labels).toEqual({ "playbooks/run": "run_x", "playbooks/step": "work", "playbooks/attempt": "1" });
    expect(created.config).toMatchObject({ provider: "claude/claude-opus-5-5", modeId: "bypassPermissions" });
    expect(created.config.options).toBeUndefined();
    expect(created.config.systemPrompt).toMatch(/push the branch, and name it/);
    expect(created.config.systemPrompt).toMatch(/fenced\n`json` block/);
    const [prompt] = remote.agents.get("remote-1")!.sent;
    expect(prompt).toContain(`Work in ${HOST.cwd}`);
    expect(prompt).toContain("Ship it");
    expect(prompt).toMatch(/push your branch/);
    expect(step().attempts[0]).toMatchObject({ agentId: "remote-1", host: HOST, target: "claude/claude-opus-5-5", agents: [{ agentId: "remote-1", why: "chain" }] });
  });

  it("completes from the json block of its last message", async () => {
    const { runtime, store, remote, local, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(step().attempts[0]).toMatchObject({ report: RESULT, turnEnd: "completed" });
    await vi.waitFor(() => expect(local.agents.get("m")!.sent.join("\n")).toMatch(/step "work" attempt 1 reported success: Pushed feat\/x/));
    await runtime.completeStep("m", "run_x", "work", { outcome: "success" });
    expect(store.get("run_x")!.status).toBe("completed");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt).not.toBeNull());
    expect((runFull(store.get("run_x")!) as { steps: Record<string, unknown> }).steps.work).toMatchObject({ agentId: "remote-1", host: HOST });
  });

  it("keeps waiting while the turn runs", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", null, "timeout");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(step().status).toBe("running");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
  });

  it("asks once for a missing block, then leaves the step to the manager, who can read the conversation", async () => {
    const { runtime, store, remote, local, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    const agent = remote.agents.get("remote-1")!;
    remote.end("remote-1", "All done, see feat/x");
    await vi.waitFor(() => expect(agent.sent).toHaveLength(2));
    expect(agent.sent[1]).toMatch(/without a usable result for step "work": your last message has no fenced `json` block/);
    expect(agent.sent[1]).not.toMatch(/report_step_result/);
    expect(step().status).toBe("running");
    remote.end("remote-1", "I said it is done");
    await settled("reported");
    expect(step().attempts[0]).toMatchObject({ report: null, lastMessage: "I said it is done" });
    await vi.waitFor(() => expect(local.agents.get("m")!.sent.join("\n")).toMatch(/runs on host "srv_gpu" and the plugin could not record its result.*read_agent_conversation/s));
    expect(agent.sent).toHaveLength(2);
    expect((await runtime.readTimeline("remote-1", { limit: 10 })).entries).toHaveLength(4);
    await runtime.completeStep("m", "run_x", "work", { outcome: "success", summary: "read", outputs: { branch: "feat/x" } });
    expect(store.get("run_x")!.status).toBe("completed");
  });

  it("refuses outputs the step does not declare or misses, and says why", async () => {
    const { runtime, store, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    const agent = remote.agents.get("remote-1")!;
    remote.end("remote-1", block({ ...RESULT, outputs: { url: "x" } }));
    await vi.waitFor(() => expect(agent.sent).toHaveLength(2));
    expect(agent.sent[1]).toMatch(/missing output "branch".*unknown output "url"/);
    expect(agent.sent[1]).not.toMatch(/report_step_result/);
    expect(history(store, "remote_result_refused")).toHaveLength(1);
    expect(step().attempts[0]!.report).toBeNull();
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(step().attempts[0]!.report).toEqual(RESULT);
  });

  it("fails the step with a clear message when its turn fails, without moving to another provider", async () => {
    const { runtime, remote, local, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", "You've hit your weekly limit · resets 3pm", "error");
    await settled("reported");
    expect(step().attempts[0]).toMatchObject({ turnEnd: "failed", report: null });
    expect(remote.create).toHaveBeenCalledTimes(1);
    expect(local.create).not.toHaveBeenCalled();
  });

  it("tells the manager once that the remote agent waits for a permission", async () => {
    const { runtime, store, remote, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", null, "permission");
    remote.end("remote-1", null, "permission");
    await vi.waitFor(() => expect(history(store, "remote_permission")).toHaveLength(1));
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(history(store, "remote_permission")).toHaveLength(1);
  });
});

describe("a host that cannot take the step", () => {
  it("fails the attempt, names the host and never uses the local daemon", async () => {
    const { runtime, local, step } = await setup({ reachable: false });
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/step "work" attempt 1 failed: Paseo host "srv_gpu" cannot be reached: Host srv_gpu is offline/);
    expect(step().status).toBe("reported");
    expect(step().attempts[0]).toMatchObject({ agentId: "unstarted:run_x:work:1", host: HOST, report: { outcome: "failure", summary: expect.stringMatching(/"srv_gpu" cannot be reached/) } });
    expect(local.create).not.toHaveBeenCalled();
    await expect(runtime.nudgeStep("run_x", "work", "go")).rejects.toThrow(/no agent to nudge: it could not start on its host/);
    await runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
    expect(step().status).toBe("ready");
  });

  it("fails the attempt when the cwd cannot be opened there", async () => {
    const { runtime, remote, local, step } = await setup();
    remote.state.openError = "no such directory";
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/host "srv_gpu" could not start an agent in \/home\/me\/repo: no such directory/);
    expect(step().status).toBe("reported");
    expect(local.create).not.toHaveBeenCalled();
  });

  it("applies the step's retries in a run with no manager, then fails the run with the reason", async () => {
    const { runtime, store, local, client, step } = await setup({ reachable: false, source: playbook({ mode: "none", retries: 1 }) });
    await (runtime as unknown as { tick(): Promise<void> }).tick();
    await vi.waitFor(() => expect(store.get("run_x")!.status).toBe("failed"));
    expect(step().attempts).toHaveLength(2);
    expect(client).toHaveBeenCalledTimes(2);
    expect(store.get("run_x")!.failure).toMatch(/"srv_gpu" cannot be reached/);
    expect(local.create).not.toHaveBeenCalled();
  });

  it("starts by itself and wakes the manager with the failure", async () => {
    const { runtime, local, settled } = await setup({ reachable: false, autoStart: true });
    await (runtime as unknown as { tick(): Promise<void> }).tick();
    await settled("reported");
    await vi.waitFor(() => expect(local.agents.get("m")!.sent.join("\n")).toMatch(/reported failure: Paseo host "srv_gpu" cannot be reached/));
  });

  it("fails a running step once its host stays out of reach", async () => {
    const { runtime, remote, local, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    remote.drop("connection lost");
    await settled("reported");
    expect(step().attempts[0]).toMatchObject({ turnEnd: "failed", report: { outcome: "failure", summary: expect.stringMatching(/lost contact with host "srv_gpu".*connection lost/) } });
    expect(local.create).not.toHaveBeenCalled();
  });

  it("survives a short interruption", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    remote.drop("blip");
    remote.state.down = null;
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    expect(step().status).toBe("running");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
  });

  it("treats an agent archived on its host as lost", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    remote.agents.get("remote-1")!.archivedAt = "now";
    remote.end("remote-1", null, "timeout");
    await settled("reported");
    expect(step().attempts[0]!.turnEnd).toBe("lost");
  });
});

describe("a remote step after a plugin restart", () => {
  it("reads a result finished meanwhile, without prompting the agent again", async () => {
    const { runtime, open, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.dispose();
    expect(step().status).toBe("running");
    remote.end("remote-1", block(RESULT));
    await open();
    await settled("reported");
    expect(step().attempts[0]).toMatchObject({ agentId: "remote-1", host: HOST, report: RESULT });
    expect(remote.agents.get("remote-1")!.sent).toHaveLength(1);
  });

  it("waits for an agent that still works", async () => {
    const { runtime, open, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.dispose();
    await open();
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    expect(step().status).toBe("running");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
  });
});

describe("controls of a remote step", () => {
  it("nudges the remote agent and reads its new result", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block({ ...RESULT, summary: "first" }));
    await settled("reported");
    await runtime.nudgeStep("run_x", "work", "Also update the docs");
    expect(remote.agents.get("remote-1")!.sent.at(-1)).toMatch(/^Also update the docs\n\n.*`json`/s);
    remote.end("remote-1", block({ ...RESULT, summary: "second" }));
    await settled("reported");
    expect(step().attempts[0]!.report!.summary).toBe("second");
  });

  it("moves to another model of the same host, checked against that host", async () => {
    const { runtime, remote, local, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await expect(runtime.nudgeStep("run_x", "work", "", false, { target: "claude/local-only" })).rejects.toThrow(/has no model "local-only"/);
    await runtime.nudgeStep("run_x", "work", "", false, { target: "claude/remote-only" });
    expect(step().attempts[0]).toMatchObject({ agentId: "remote-2", target: "claude/remote-only", host: HOST });
    expect(local.create).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt).not.toBeNull());
    remote.end("remote-2", block(RESULT));
    await settled("reported");
  });

  it("starts on the manager's model without leaving the host", async () => {
    const { runtime, remote, local } = await setup();
    await runtime.startStep("m", "run_x", "work", "", { target: "claude/remote-only" });
    expect((remote.create.mock.calls[0]![0] as { config: { provider: string } }).config.provider).toBe("claude/remote-only");
    expect(local.create).not.toHaveBeenCalled();
  });

  it("stops the remote agent when the run is canceled", async () => {
    const { runtime, store, remote } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.cancelRun("run_x", "no longer needed", null);
    expect(store.get("run_x")!.status).toBe("canceled");
    await vi.waitFor(() => {
      const agent = remote.agents.get("remote-1")!;
      expect(agent.reloads > 0 || agent.archivedAt !== null).toBe(true);
    });
  });

  it("cancels the run even when the host is gone, and notes the agent left there", async () => {
    const { runtime, store, remote } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.drop("connection lost");
    await runtime.cancelRun("run_x", "no longer needed", null);
    expect(store.get("run_x")!.status).toBe("canceled");
    await vi.waitFor(() => expect(history(store, "remote_agent_left").join()).toMatch(/agent remote-1 on host "srv_gpu".*connection lost/));
  });

  it("gets a new agent for its next attempt", async () => {
    const { runtime, store, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    await runtime.completeStep("m", "run_x", "work", { outcome: "success" });
    await store.mutate("run_x", (run) => void engineRestart(run, "work", { comment: null, by: null, now: new Date().toISOString() }));
    await runtime.startStep("m", "run_x", "work", "");
    expect(step().attempts.at(-1)).toMatchObject({ n: 2, agentId: "remote-2", host: HOST });
  });
});

describe("a run whose definition changed under the loader's checks", () => {
  it("is refused before any agent is created", async () => {
    const { runtime, store, remote, step } = await setup();
    await store.mutate("run_x", (run) => void (run.playbook.roles.implementer!.readonly = true));
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/cannot run on host "srv_gpu": role "implementer" is readonly/);
    expect(step().status).toBe("ready");
    expect(remote.create).not.toHaveBeenCalled();
  });
});

describe("a local step", () => {
  it("never asks for a host and stores none", async () => {
    const { runtime, store, local, remote, client, step } = await setup({ source: playbook({ tier: "here" }) });
    await runtime.startStep("m", "run_x", "work", "");
    expect(local.create).toHaveBeenCalledTimes(1);
    expect(local.create.mock.calls[0]![0]).toMatchObject({ parent: "m", config: { systemPrompt: expect.stringMatching(/call the report_step_result tool exactly once/) } });
    expect(client).not.toHaveBeenCalled();
    expect(remote.create).not.toHaveBeenCalled();
    expect(step().attempts[0]).not.toHaveProperty("host");
    expect((runFull(store.get("run_x")!) as { steps: Record<string, unknown> }).steps.work).not.toHaveProperty("host");
  });
});
