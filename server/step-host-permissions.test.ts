import { describe, expect, it, vi } from "vitest";
import { openPermissionGate } from "./engine";
import { block, history, playbook, type PermissionRequest, RESULT, setup } from "../test/step-host-fixture";

const bash = (id: string, command = "make test"): PermissionRequest => ({ id, name: "Bash", kind: "tool", input: { command } });
const PENDING = (run: { gates: Array<{ status: string }> }) => run.gates.filter((gate) => gate.status === "pending");

async function started(policy?: string) {
  const ctx = await setup({ source: playbook(policy ? { head: `permissions: { on_request: ${policy} }` } : {}) });
  await ctx.runtime.startStep("m", "run_x", "work", "");
  await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.finish).toHaveLength(1));
  const run = () => ctx.store.get("run_x")!;
  const gate = async () => {
    await vi.waitFor(() => expect(PENDING(run())).toHaveLength(1));
    return run().gates.at(-1)!;
  };
  const decide = (gateId: string, decision: string, comment: string | null = null) => ctx.runtime.decideGate("run_x", gateId, { decision, comment, by: "Ada", via: "panel", now: new Date().toISOString() });
  return { ...ctx, run, gate, decide };
}

describe("a remote step agent's permission request", () => {
  it("is allowed on its host by default, once, and logged", async () => {
    const { store, remote, local, settled } = await started();
    remote.ask("remote-1", bash("r1"));
    await vi.waitFor(() => expect(history(store, "permission_authorized")).toHaveLength(1));
    expect(remote.answers).toEqual([{ agentId: "remote-1", requestId: "r1", behavior: "allow" }]);
    expect(local.answers).toEqual([]);
    expect(history(store, "permission_authorized")[0]).toMatch(/make test: allowed by plugin policy/);
    expect(history(store, "remote_permission")).toEqual([]);
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(remote.answers).toHaveLength(1);
  });

  it("is denied by the deny policy, with the usual message", async () => {
    const { store, remote } = await started("deny");
    remote.ask("remote-1", bash("r1"));
    await vi.waitFor(() => expect(history(store, "permission_denied")).toHaveLength(1));
    expect(remote.answers).toEqual([{ agentId: "remote-1", requestId: "r1", behavior: "deny", message: expect.stringMatching(/pick another way/) }]);
  });

  it("opens one gate with escalate; the panel's decision is answered on the host", async () => {
    const { remote, local, run, gate, decide } = await started("escalate");
    remote.ask("remote-1", bash("r1"));
    const opened = await gate();
    expect(opened).toMatchObject({ kind: "permission", stepId: "work", permission: { agentId: "remote-1", requestId: "r1" } });
    // Several more reads of the same request change nothing.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(run().gates).toHaveLength(1);
    expect(remote.answers).toEqual([]);
    await decide(opened.id, "deny", "not on that machine");
    expect(remote.answers).toEqual([{ agentId: "remote-1", requestId: "r1", behavior: "deny", message: expect.stringMatching(/not on that machine/) }]);
    expect(local.answers).toEqual([]);
    expect(run().gates[0]).toMatchObject({ status: "deny", decidedBy: "Ada" });
    expect((await decide(opened.id, "allow")).alreadyDecided).toBe(true);
    expect(remote.answers).toHaveLength(1);
  });

  it("answers once when two decisions meet", async () => {
    const { remote, gate, decide } = await started("escalate");
    remote.ask("remote-1", bash("r1"));
    const { id } = await gate();
    const results = await Promise.allSettled([decide(id, "allow"), decide(id, "deny")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(remote.answers).toHaveLength(1);
  });

  it("refuses a decision the gate does not have before it reaches the host", async () => {
    const { remote, gate, decide } = await started("escalate");
    remote.ask("remote-1", bash("r1"));
    await expect(decide((await gate()).id, "maybe")).rejects.toThrow(/not a choice/);
    expect(remote.answers).toEqual([]);
  });

  it("keeps the gate open and says so when the host cannot be reached", async () => {
    const { store, remote, run, gate, decide } = await started("escalate");
    remote.ask("remote-1", bash("r1"));
    const { id } = await gate();
    remote.state.down = "connection lost";
    await expect(decide(id, "allow")).rejects.toThrow(/host "srv_gpu".*connection lost.*stays open/s);
    expect(PENDING(run())).toHaveLength(1);
    expect(history(store, "permission_authorized")).toEqual([]);
    expect(history(store, "permission_unanswered")).toHaveLength(1);
    remote.state.down = null;
    await decide(id, "allow");
    expect(remote.answers).toEqual([{ agentId: "remote-1", requestId: "r1", behavior: "allow" }]);
    expect(run().gates[0]!.status).toBe("allow");
  });

  it("never takes a sent answer for a received one", async () => {
    const { store, remote, run, gate, decide } = await started("escalate");
    remote.ask("remote-1", bash("r1"));
    const { id } = await gate();
    remote.state.dropAnswers = true;
    await expect(decide(id, "allow")).rejects.toThrow(/did not confirm/);
    expect(PENDING(run())).toHaveLength(1);
    expect(history(store, "permission_authorized")).toEqual([]);
  });

  it("does not record the policy's answer either until the host confirms it, and tries again", async () => {
    const { store, remote } = await started();
    remote.state.dropAnswers = true;
    remote.ask("remote-1", bash("r1"));
    await vi.waitFor(() => expect(remote.answers.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(history(store, "permission_unanswered")).toHaveLength(1));
    expect(history(store, "permission_authorized")).toEqual([]);
    remote.state.dropAnswers = false;
    await vi.waitFor(() => expect(history(store, "permission_authorized")).toHaveLength(1));
    expect(history(store, "permission_unanswered")).toHaveLength(1);
  });

  it("is handled after a restart when it was raised while the plugin was away", async () => {
    const { runtime, open, remote, store } = await started();
    await runtime.dispose();
    remote.ask("remote-1", bash("r1"));
    await open();
    await vi.waitFor(() => expect(history(store, "permission_authorized")).toHaveLength(1));
    expect(remote.answers).toHaveLength(1);
  });

  it("keeps its open gate across a restart, answered once", async () => {
    const { runtime, open, remote, run, gate } = await started("escalate");
    remote.ask("remote-1", bash("r1"));
    const { id } = await gate();
    await runtime.dispose();
    const next = await open();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(run().gates).toHaveLength(1);
    await next.decideGate("run_x", id, { decision: "allow", comment: null, by: "Ada", via: "panel", now: new Date().toISOString() });
    expect(remote.answers).toHaveLength(1);
  });

  it("closes its gate when someone answered on the host, not when the host is out of reach", async () => {
    const { runtime, remote, run, gate } = await started("escalate");
    remote.ask("remote-1", bash("r1"));
    await gate();
    remote.state.down = "connection lost";
    await runtime.watchEvents(Date.now());
    await new Promise((resolve) => setTimeout(resolve, 5));
    remote.state.down = null;
    expect(PENDING(run())).toHaveLength(1);
    remote.agents.get("remote-1")!.pending = [];
    await runtime.watchEvents(Date.now());
    await vi.waitFor(() => expect(run().gates[0]).toMatchObject({ status: "dismissed" }));
    expect(remote.answers).toEqual([]);
  });

  it("closes its gate when its step ends or the run is canceled, even with the host gone", async () => {
    const { runtime, remote, run, gate } = await started("escalate");
    remote.ask("remote-1", bash("r1"));
    await gate();
    remote.state.down = "connection lost";
    await runtime.cancelRun("run_x", "no longer needed", null);
    await runtime.watchEvents(Date.now());
    await vi.waitFor(() => expect(PENDING(run())).toHaveLength(0));
  });

  it("leaves questions and plans to a human on the host, and says so once", async () => {
    const { store, remote, local, settled } = await started();
    remote.ask("remote-1", { id: "q1", name: "AskUserQuestion", kind: "question" });
    await vi.waitFor(() => expect(history(store, "remote_permission")).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(history(store, "remote_permission")).toHaveLength(1);
    expect(remote.answers).toEqual([]);
    await vi.waitFor(() => expect(local.agents.get("m")!.sent.join("\n")).toMatch(/AskUserQuestion.*on its host/s));
    remote.agents.get("remote-1")!.pending = [];
    remote.end("remote-1", block(RESULT));
    await settled("reported");
  });
});

describe("what may change while a remote gate is being answered", () => {
  const now = () => new Date().toISOString();
  /** Runs `change` once, during the `nth` read of the agent that the decision makes. */
  async function deciding(change: (ctx: Awaited<ReturnType<typeof started>>) => Promise<unknown>, options: { read: "before" | "after"; policy?: string }) {
    const ctx = await started(options.policy ?? "escalate");
    ctx.remote.ask("remote-1", bash("r1"));
    const { id } = await ctx.gate();
    let changed = false;
    ctx.remote.state.onRefresh = async () => {
      if (changed || !deciding || (options.read === "after") !== ctx.remote.answers.length > 0) return;
      changed = true;
      await change(ctx);
    };
    let deciding = false;
    const by = (managerId?: string, ref = id, decision = "allow") => {
      deciding = true;
      return ctx.runtime.decideGate("run_x", ref, { decision, comment: null, by: "Ada", via: managerId ? "chat" : "panel", now: now() }, managerId);
    };
    return { ...ctx, id, by };
  }
  const replaceManager = ({ store }: { store: { mutate(id: string, fn: (run: { managerAgentId: string }) => void): Promise<unknown> } }) => store.mutate("run_x", (run) => void (run.managerAgentId = "m2"));

  it("refuses a manager that was already replaced", async () => {
    const { store, remote, run, by } = await deciding(async () => undefined, { read: "before" });
    await replaceManager({ store });
    await expect(by("m")).rejects.toThrow(/Manager changed during gate decision/);
    expect(remote.answers).toEqual([]);
    expect(PENDING(run())).toHaveLength(1);
  });

  it("refuses a manager replaced while the host is read", async () => {
    const { store, remote, run, by } = await deciding(replaceManager, { read: "before" });
    await expect(by("m")).rejects.toThrow(/Manager changed during gate decision/);
    expect(remote.answers).toEqual([]);
    expect(PENDING(run())).toHaveLength(1);
    expect(history(store, "permission_unanswered")).toEqual([]);
  });

  it("lets a panel decision through whoever the manager is", async () => {
    const { remote, run, by } = await deciding(replaceManager, { read: "before" });
    await by();
    expect(remote.answers).toHaveLength(1);
    expect(run().gates[0]).toMatchObject({ status: "allow", decidedBy: "Ada" });
  });

  it("records a decision the host has, and notes that the manager changed meanwhile", async () => {
    const { store, remote, run, by } = await deciding(replaceManager, { read: "after" });
    await by("m");
    expect(remote.answers).toHaveLength(1);
    expect(run().gates[0]).toMatchObject({ status: "allow", decidedBy: "Ada" });
    expect(history(store, "permission_authorized").join()).toMatch(/the manager changed while the answer was on its way/);
  });

  it("sends one answer for a manager's and a panel's decision at once", async () => {
    const { remote, run, by } = await deciding(async () => undefined, { read: "before" });
    const results = await Promise.allSettled([by("m"), by(undefined, undefined, "deny")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(remote.answers).toHaveLength(1);
    expect(run().gates[0]!.status).toBe(remote.answers[0]!.behavior);
  });

  it("does not answer for a run canceled while the host is read", async () => {
    const { remote, by } = await deciding(({ runtime }) => runtime.cancelRun("run_x", "stop", null), { read: "before" });
    remote.state.ignoreStops = true;
    await expect(by()).rejects.toThrow(/no longer waits/);
    expect(remote.answers).toEqual([]);
  });

  it("does not answer a gate closed while the host is read, nor another gate of the same step", async () => {
    const { remote, run, by } = await deciding(({ store, runtime }) => runtime.onPermissionResolved("remote-1", "r1").then(() => store.mutate("run_x", (current) => void openPermissionGate(current, { stepId: "work", agentId: "remote-1", requestId: "r2", tool: "Bash", summary: "another", details: "" }, now()))), { read: "before" });
    expect((await by(undefined, "work")).alreadyDecided).toBe(true);
    expect(remote.answers).toEqual([]);
    expect(run().gates.map((gate) => gate.status)).toEqual(["dismissed", "pending"]);
  });

  it("keeps the decision when the agent ends its turn before the answer is confirmed", async () => {
    const { store, remote, run, by, settled } = await deciding(async (ctx) => {
      ctx.remote.end("remote-1", block(RESULT));
      await ctx.settled("reported");
    }, { read: "after" });
    await by();
    await settled("reported");
    expect(run().gates[0]).toMatchObject({ status: "allow", decidedBy: "Ada" });
    expect(history(store, "permission_authorized")).toHaveLength(1);
  });

  it("does not answer by policy for a run canceled while the host is read", async () => {
    const { runtime, store, remote } = await started();
    let reads = 0;
    remote.state.ignoreStops = true;
    remote.state.onRefresh = async () => {
      // The first read lists the request; the second one precedes the answer.
      if (++reads === 2) await runtime.cancelRun("run_x", "stop", null);
    };
    remote.ask("remote-1", bash("r1"));
    await vi.waitFor(() => expect(store.get("run_x")!.status).toBe("canceled"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(remote.answers).toEqual([]);
    expect(history(store, "permission_authorized")).toEqual([]);
  });
});
