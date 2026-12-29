import { describe, expect, it, vi } from "vitest";
import { block, history, playbook, type PermissionRequest, RESULT, setup } from "../test/step-host-fixture";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const bash = (id: string, command = "make test"): PermissionRequest => ({ id, name: "Bash", kind: "tool", input: { command } });
type Ctx = Awaited<ReturnType<typeof setup>>;
const run = (ctx: Ctx, id = "run_x") => ctx.store.get(id)!;
const pending = (ctx: Ctx, id = "run_x") => run(ctx, id).gates.filter((gate) => gate.status === "pending");
const decide = (ctx: Ctx, gateId: string, decision: string, id = "run_x") => ctx.runtime.decideGate(id, gateId, { decision, comment: null, by: "Ada", via: "panel", now: new Date().toISOString() });

const HOSTS = `tiers:
  gpu: { provider: claude, model: remote-only, mode: bypassPermissions, host: { serverId: srv_gpu, cwd: /home/me/repo } }
  other: { provider: claude, model: remote-only, mode: bypassPermissions, host: { serverId: srv_b, cwd: /home/me/repo } }
`;
const twoSteps = (head = "") => `
title: Release
${head}
steps:
  - id: work
    role: { name: implementer, agent: { tier: gpu }, prompt: "Work" }
    outputs: { branch: {} }
  - id: side
    role: { name: implementer, agent: { tier: other }, prompt: "Side" }
    outputs: { branch: {} }
`;

describe("1: a decision for a request on one host", () => {
  /** Two steps on two hosts, each with a subagent `kid` whose request `r1` asks for the same. */
  const both = async () => {
    const ctx = await setup({ source: twoSteps(), defaults: HOSTS, others: ["srv_b"] });
    await ctx.runtime.startStep("m", "run_x", "work", "");
    await ctx.runtime.startStep("m", "run_x", "side", "");
    const other = ctx.others.srv_b!;
    await vi.waitFor(() => expect([...ctx.remote.agents.values(), ...other.agents.values()].map((agent) => agent.sent.length)).toEqual([1, 1]));
    return { ...ctx, other };
  };

  it("is not given again to the same request on another host, when the first host never confirmed it", async () => {
    const ctx = await both();
    ctx.remote.spawn("kid", "remote-1").pending.push(bash("r1"));
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(1));
    // The answer leaves, then the host cannot be asked whether it arrived.
    const answers = ctx.remote.answers;
    ctx.remote.state.onRefresh = async () => {
      if (answers.length > 0) throw new Error("gone");
    };
    await decide(ctx, pending(ctx)[0]!.id, "allow");
    expect(answers).toHaveLength(1);
    expect(history(ctx.store, "permission_authorized")[0]).toContain("not confirmed");
    ctx.other.spawn("kid", "srv_b-1").pending.push(bash("r1"));
    await wait(60);
    expect(ctx.other.answers).toEqual([]);
    expect(pending(ctx).map((gate) => gate.stepId)).toEqual(["side"]);
    await decide(ctx, pending(ctx)[0]!.id, "deny");
    expect(ctx.other.answers).toMatchObject([{ agentId: "kid", behavior: "deny" }]);
  });

  it("both requests get a gate of their own, and each answer goes to its host", async () => {
    const ctx = await both();
    ctx.remote.spawn("kid", "remote-1").pending.push(bash("r1"));
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(1));
    ctx.other.spawn("kid", "srv_b-1").pending.push(bash("r1"));
    await vi.waitFor(() => expect(pending(ctx).map((gate) => gate.stepId)).toEqual(["work", "side"]));
    // Decided at once: neither waits for the other one, nor takes its answer.
    await Promise.all([decide(ctx, pending(ctx)[0]!.id, "allow"), decide(ctx, pending(ctx)[1]!.id, "deny")]);
    expect(ctx.remote.answers).toMatchObject([{ agentId: "kid", behavior: "allow" }]);
    expect(ctx.other.answers).toMatchObject([{ agentId: "kid", behavior: "deny" }]);
  });

  it("the end of one step leaves the other's gate open", async () => {
    const ctx = await both();
    ctx.remote.spawn("kid", "remote-1").pending.push(bash("r1"));
    ctx.other.spawn("kid", "srv_b-1").pending.push(bash("r1"));
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(2));
    ctx.remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(run(ctx).steps.work!.status).toBe("reported"));
    expect(pending(ctx).map((gate) => gate.stepId)).toEqual(["side"]);
  });

  it("an event of an agent of this daemon with the same id does not close it", async () => {
    const ctx = await both();
    ctx.remote.spawn("kid", "remote-1").pending.push(bash("r1"));
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(1));
    await ctx.runtime.onPermissionResolved("kid", "r1");
    await wait(30);
    expect(pending(ctx)).toHaveLength(1);
  });
});

const ESCALATE = playbook({ head: "permissions: { remote: { on_request: escalate } }" });
const working = async (options: Parameters<typeof setup>[0] = {}) => {
  const ctx = await setup({ source: ESCALATE, ...options });
  await ctx.runtime.startStep("m", "run_x", "work", "");
  await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.finish).toHaveLength(1));
  return ctx;
};
/** A gate as 3419803 saved it. */
const asBefore = (saved: unknown) => {
  for (const gate of (saved as { gates: Array<{ permission?: Record<string, unknown> }> }).gates) if (gate.permission) for (const field of ["serverId", "root"]) delete gate.permission[field];
};

describe("6: a host that is lost while a subagent waits for a human", () => {
  const asked = async () => {
    const ctx = await working();
    ctx.remote.spawn("kid", "remote-1").pending.push(bash("r1"));
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(1));
    return ctx;
  };

  it("does not end the step, and the gate can be decided once the host is back", async () => {
    const ctx = await asked();
    ctx.remote.drop("Host srv_gpu is offline");
    // Well past the limit (20 ms, reads every ms).
    await wait(150);
    expect(ctx.step().status).toBe("running");
    expect(pending(ctx)).toHaveLength(1);
    ctx.remote.state.down = null;
    await decide(ctx, pending(ctx)[0]!.id, "allow");
    expect(ctx.remote.answers).toMatchObject([{ agentId: "kid", behavior: "allow" }]);
    // Nothing waits for a human any more: a host that stays away ends the step again.
    ctx.remote.drop("Host srv_gpu is offline");
    await ctx.settled("reported");
  });

  it.each([["", () => undefined], [" saved by an earlier version", asBefore]])("nor after a restart of the plugin%s", async (_name, edit) => {
    const ctx = await asked();
    await ctx.runtime.dispose();
    ctx.remote.drop("Host srv_gpu is offline");
    const next = { ...ctx, ...(await ctx.reopen(edit)) };
    await wait(150);
    expect(run(next).steps.work!.status).toBe("running");
    expect(pending(next)).toHaveLength(1);
    ctx.remote.state.down = null;
    await decide(next, pending(next)[0]!.id, "deny");
    expect(ctx.remote.answers).toMatchObject([{ agentId: "kid", behavior: "deny" }]);
    ctx.remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(run(next).steps.work!.status).toBe("reported"));
  });
});

describe("7: requests that are still open after a restart of the plugin", () => {
  const LIMIT = 50;
  const flood = (ctx: Ctx, from: number, to: number) => {
    for (let n = from; n <= to; n++) ctx.remote.agents.get("remote-1")!.pending.push(bash(`r${n}`, `make t${n}`));
    for (const finish of ctx.remote.agents.get("remote-1")!.finish.splice(0)) finish("permission");
  };

  it.each([["", () => undefined], [" saved by an earlier version", asBefore]])("are not counted twice%s", async (_name, edit) => {
    const ctx = await working();
    flood(ctx, 1, LIMIT);
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(LIMIT));
    await ctx.runtime.dispose();
    const next = { ...ctx, ...(await ctx.reopen(edit)) };
    await wait(100);
    expect(run(next).steps.work!.status).toBe("running");
    expect(pending(next)).toHaveLength(LIMIT);
    // The limit still holds.
    flood(next, LIMIT + 1, LIMIT + 1);
    await vi.waitFor(() => expect(run(next).steps.work!.status).toBe("reported"));
    expect(run(next).steps.work!.attempts[0]!.report!.summary).toContain("more than 50 requests for a human");
  });

  it("nor are questions, which have no gate", async () => {
    const ctx = await working();
    const agent = ctx.remote.agents.get("remote-1")!;
    for (let n = 1; n <= LIMIT; n++) agent.pending.push({ id: `q${n}`, name: `Question${n}`, kind: "question" });
    for (const finish of agent.finish.splice(0)) finish("permission");
    await vi.waitFor(() => expect(history(ctx.store, "remote_permission")).toHaveLength(LIMIT));
    await ctx.runtime.dispose();
    const next = { ...ctx, ...(await ctx.reopen(() => undefined)) };
    await wait(100);
    expect(run(next).steps.work!.status).toBe("running");
  });

  it("nor is one whose answer by the policy has to be tried again", async () => {
    const ctx = await working({ source: playbook({ head: "permissions: { remote: { on_request: authorize } }" }) });
    const counted = (ctx.runtime as unknown as { remotePermissions: { raised: Map<string, unknown> } }).remotePermissions;
    let refused = 0;
    ctx.remote.state.onRefresh = async () => {
      // Read for the answer, not for the list of requests.
      if (ctx.remote.agents.get("remote-1")!.pending.length > 0 && ctx.remote.answers.length === 0 && refused < 12 && refused++ % 2 === 1) throw new Error("busy");
    };
    ctx.remote.ask("remote-1", bash("r1"));
    await vi.waitFor(() => expect(ctx.remote.answers).toHaveLength(1), { timeout: 3_000 });
    await vi.waitFor(() => expect(JSON.stringify([...counted.raised.values()])).toMatch(/^\[(1|\{"human":0,"policy":1\})\]$/));
  });
});
