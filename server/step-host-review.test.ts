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
