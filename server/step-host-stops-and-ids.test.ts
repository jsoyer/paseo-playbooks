import { describe, expect, it, vi } from "vitest";
import { newRun } from "./engine";
import { block, playbook, type PermissionRequest, RESULT, setup } from "../test/step-host-fixture";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type Ctx = Awaited<ReturnType<typeof setup>>;
const run = (ctx: Pick<Ctx, "store">, id = "run_x") => ctx.store.get(id)!;
const tier = (serverId: string) => `{ provider: claude, model: remote-only, mode: bypassPermissions, host: { serverId: ${serverId}, cwd: /home/me/repo } }`;

/** Adds `run_y`, of `manager`, which has no `host` at all, beside `run_x`, which has a step on another host. */
const addLocalRun = async (ctx: Ctx, manager: string) => {
  const { playbook: hosted, workspaceDir } = run(ctx);
  const here = { ...structuredClone(hosted), permissions: undefined as never };
  here.steps = [{ ...here.steps.find((step) => step.kind === "agent")!, agent: { provider: "claude", model: "local-only" } }];
  await ctx.store.create(newRun({ id: "run_y", playbook: here, workspaceId: "ws-y", workspaceDir, projectId: "p", branch: null, managerAgentId: manager, inputs: {}, now: new Date().toISOString() }));
  expect(run(ctx, "run_y").version).not.toBe(2);
  ctx.local.add(manager);
};
const startHosted = async (ctx: Ctx, daemon = ctx.remote) => {
  await ctx.runtime.startStep("m", "run_x", "work", "");
  const id = ctx.step().attempts[0]!.agentId;
  await vi.waitFor(() => expect(daemon.agents.get(id)!.finish).toHaveLength(1));
  return id;
};

describe("an agent of this daemon that has the id of one on another host", () => {
  it.each([["", {}], [", when this daemon's own id cannot be read", { hostsError: "no hosts" }]])("a manager that is archived fails its run%s", async (_name, options) => {
    const ctx = await setup(options);
    expect(await startHosted(ctx)).toBe("remote-1");
    await addLocalRun(ctx, "remote-1");
    await ctx.runtime.onAgentArchived("remote-1", null);
    expect(run(ctx, "run_y").status).toBe("failed");
    expect(run(ctx)).toMatchObject({ status: "running", steps: { work: { status: "running" } } });
  });

  it("nor does the archived manager's id leave the gate of a decider on another host to a human", async () => {
    const source = `
title: Release
steps:
  - id: ok
    gate: { question: "Ship it?", decider: { by: role, role: reviewer, agent: { tier: gpu } } }
  - id: work
    role: { name: implementer, agent: { tier: gpu }, prompt: "Work" }
    outputs: { branch: {} }
`;
    const ctx = await setup({ source });
    await ctx.runtime.requestGate("m", "run_x", "ok", "Ship?", "");
    await vi.waitFor(() => expect(run(ctx).gates[0]?.deciderAgentId).toBe("remote-1"));
    await addLocalRun(ctx, "remote-1");
    await ctx.runtime.onAgentArchived("remote-1", null);
    expect(run(ctx, "run_y").status).toBe("failed");
    expect(run(ctx).gates[0]).toMatchObject({ status: "pending", escalated: null });
  });

  it("a manager whose turn ends has its tokens counted for its own run", async () => {
    const ctx = await setup();
    await startHosted(ctx);
    await addLocalRun(ctx, "remote-1");
    ctx.local.agents.get("remote-1")!.usage = { inputTokens: 150, outputTokens: 15 };
    await ctx.runtime.onTurnEnded("remote-1", "completed");
    expect(run(ctx, "run_y").managerUsage).toMatchObject({ inputTokens: 150, outputTokens: 15 });
    expect(ctx.step().status).toBe("running");
    // The other agent's turn is counted from zero, not from what the manager spent.
    ctx.remote.agents.get("remote-1")!.usage = { inputTokens: 200, outputTokens: 20 };
    ctx.remote.end("remote-1", block(RESULT));
    await ctx.settled("reported");
    expect(ctx.step().attempts[0]!.usage).toMatchObject({ inputTokens: 200, outputTokens: 20 });
  });

  it("a manager's permission request follows its own run's policy", async () => {
    const ctx = await setup({ source: playbook({ head: "permissions: { on_request: escalate }" }) });
    await startHosted(ctx);
    await addLocalRun(ctx, "remote-1");
    const request: PermissionRequest = { id: "r1", name: "Bash", kind: "tool", input: { command: "ls" } };
    ctx.local.agents.get("remote-1")!.pending.push(request);
    await ctx.runtime.onPermissionRequested({ id: "remote-1", parentAgentId: null }, request);
    expect(ctx.local.answers).toMatchObject([{ agentId: "remote-1", requestId: "r1", behavior: "allow" }]);
    expect(run(ctx).gates).toHaveLength(0);
  });

  /** Both runs' steps have an agent `local-3`. */
  const sameStepAgents = async () => {
    const ctx = await setup({ others: ["local"], defaults: `tiers:\n  gpu: ${tier("local")}\n` });
    const other = ctx.others.local!;
    // This daemon has `m` and `n` when the step of `run_y` starts.
    for (const id of ["a", "b"]) other.add(id);
    expect(await startHosted(ctx, other)).toBe("local-3");
    await addLocalRun(ctx, "n");
    await ctx.runtime.startStep("n", "run_y", "work", "");
    expect(run(ctx, "run_y").steps.work!.attempts[0]!.agentId).toBe("local-3");
    return { ...ctx, other };
  };

  it("a step agent that is archived is lost to its own step only", async () => {
    const ctx = await sameStepAgents();
    await ctx.runtime.onAgentArchived("local-3", null);
    expect(run(ctx, "run_y").steps.work).toMatchObject({ status: "reported", attempts: [{ turnEnd: "lost" }] });
    expect(ctx.step().status).toBe("running");
  });

  it("a step agent's report goes to its own step", async () => {
    const ctx = await sameStepAgents();
    await ctx.runtime.report("local-3", { outcome: "success", summary: "Done", outputs: { branch: "feat/y" } });
    await ctx.runtime.onTurnEnded("local-3", "completed");
    expect(run(ctx, "run_y").steps.work).toMatchObject({ status: "reported", attempts: [{ report: { summary: "Done" } }] });
    expect(ctx.step()).toMatchObject({ status: "running", attempts: [{ report: null }] });
  });

  it("a canceled run stops its own agent only", async () => {
    const ctx = await sameStepAgents();
    await ctx.runtime.cancelRun("run_y", "stop", null);
    expect(ctx.local.agents.get("local-3")!.archivedAt).toBe("now");
    await wait(30);
    expect(ctx.other.agents.get("local-3")).toMatchObject({ archivedAt: null, reloads: 0 });
    expect(ctx.step().status).toBe("running");
  });
});
