import { describe, expect, it, vi } from "vitest";
import { openPermissionGate } from "./engine";
import { block, history, playbook, type PermissionRequest, RESULT, setup } from "../test/step-host-fixture";

const bash = (id: string, command = "make test"): PermissionRequest => ({ id, name: "Bash", kind: "tool", input: { command } });
/** The one request shape `allow` rules can match: a Copilot ACP shell command. */
function copilotRequest(id: string): PermissionRequest {
  const options = [
    { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
    { optionId: "reject_once", kind: "reject_once", name: "Deny" },
  ];
  const toolCall = { toolCallId: "shell", title: "Execute shell command", kind: "execute", status: "pending", rawInput: { command: "git status", commands: ["git"] } };
  return {
    id, provider: "copilot", name: "execute", kind: "tool", detail: { type: "shell", command: "git status" },
    actions: options.map(({ optionId, name }) => ({ id: optionId, label: name, behavior: optionId.startsWith("allow") ? "allow" : "deny" })),
    metadata: { toolCallId: "shell", rawRequest: { sessionId: "session", toolCall, options }, options },
  } as PermissionRequest;
}
const PENDING = (run: { gates: Array<{ status: string }> }) => run.gates.filter((gate) => gate.status === "pending");

/** `policy`: what `permissions.remote.on_request` says; without it, the playbook sets no permissions. */
const started = (policy?: string) => startedWith(policy ? `{ remote: { on_request: ${policy} } }` : "");

async function startedWith(permissions: string) {
  const ctx = await setup({ source: playbook(permissions ? { head: `permissions: ${permissions}` } : {}) });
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
  it("is allowed on its host by an explicit authorize, once, and logged", async () => {
    const { store, remote, local, settled } = await started("authorize");
    remote.ask("remote-1", bash("r1"));
    await vi.waitFor(() => expect(history(store, "permission_authorized")).toHaveLength(1));
    expect(remote.answers).toEqual([{ agentId: "remote-1", requestId: "r1", behavior: "allow" }]);
    expect(local.answers).toEqual([]);
    expect(history(store, "permission_authorized")[0]).toMatch(/make test: allowed by plugin policy \(permissions\.remote\.on_request: authorize\)/);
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
    const { store, remote } = await started("authorize");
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
    const { runtime, open, remote, store } = await started("authorize");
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
    const { runtime, store, remote } = await started("authorize");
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

describe("permissions.remote", () => {
  const RULES = "allow: [{ provider: copilot, tool: execute, command: git status }]";
  const answered = async (store: Awaited<ReturnType<typeof started>>["store"], type: string) => {
    await vi.waitFor(() => expect(history(store, type)).toHaveLength(1));
    return history(store, type)[0]!;
  };

  it.each([
    ["no permissions block", ""],
    ["a local authorize", "{ on_request: authorize }"],
    ["a local escalate", "{ on_request: escalate }"],
  ])("asks a human by default (%s)", async (_name, permissions) => {
    const { store, remote, gate } = await startedWith(permissions);
    remote.ask("remote-1", bash("r1"));
    expect(await gate()).toMatchObject({ kind: "permission", permission: { requestId: "r1" } });
    expect(await answered(store, "permission_escalated")).toMatch(/permissions\.remote\.on_request: escalate, the default/);
    expect(remote.answers).toEqual([]);
  });

  it("denies by default when the local policy denies, and says which setting did", async () => {
    const { store, remote } = await startedWith("{ on_request: deny }");
    remote.ask("remote-1", bash("r1"));
    expect(await answered(store, "permission_denied")).toMatch(/permissions\.remote\.on_request: deny, the default/);
    expect(remote.answers).toEqual([{ agentId: "remote-1", requestId: "r1", behavior: "deny", message: expect.stringMatching(/permissions\.remote\.on_request: deny/) }]);
  });

  it("goes over a local deny when it is written", async () => {
    const { store, remote } = await startedWith("{ on_request: deny, remote: { on_request: authorize } }");
    remote.ask("remote-1", bash("r1"));
    expect(await answered(store, "permission_authorized")).toMatch(/\(permissions\.remote\.on_request: authorize\)$/);
  });

  it("never applies the local allow rules to a remote agent", async () => {
    const { remote, gate } = await startedWith(`{ on_request: escalate, ${RULES} }`);
    remote.ask("remote-1", copilotRequest("r1"));
    await gate();
    expect(remote.answers).toEqual([]);
  });

  it("applies its own allow rules, whatever the local policy", async () => {
    const { store, remote, run } = await startedWith(`{ on_request: deny, remote: { on_request: escalate, ${RULES} } }`);
    remote.ask("remote-1", copilotRequest("r1"));
    expect(await answered(store, "permission_authorized")).toMatch(/allowed once by permissions\.remote\.allow rule 1/);
    expect(remote.answers).toEqual([{ agentId: "remote-1", requestId: "r1", behavior: "allow", selectedActionId: "allow_once" }]);
    expect(run().gates).toEqual([]);
  });

  it("does not touch the agents of this daemon", async () => {
    const { runtime, store, local, remote } = await startedWith("{ on_request: authorize, remote: { on_request: deny } }");
    await runtime.onPermissionRequested({ id: "m", parentAgentId: null }, bash("r1"));
    expect(local.answers).toEqual([{ agentId: "m", requestId: "r1", behavior: "allow" }]);
    expect(remote.answers).toEqual([]);
    expect(await answered(store, "permission_authorized")).toMatch(/allowed by plugin policy \(permissions\.on_request\) \(permissions\.on_request: authorize\)$/);
  });

  it("covers a subagent of a hosted step agent that this daemon sees", async () => {
    const { runtime, local, gate } = await started();
    await runtime.onPermissionRequested({ id: "kid", parentAgentId: "remote-1" }, bash("r1"));
    expect(await gate()).toMatchObject({ stepId: "work", permission: { agentId: "kid" } });
    expect(local.answers).toEqual([]);
  });

  it("gives a run saved before the setting the safe default", async () => {
    const { runtime, remote, reopen } = await started();
    await runtime.dispose();
    // As an older version wrote it: a permissions object that knows nothing of `remote`, or none at all.
    for (const permissions of [{ onRequest: "authorize" }, undefined]) {
      const again = await reopen((run) => {
        if (permissions) run.playbook.permissions = permissions;
        else delete run.playbook.permissions;
      });
      expect(again.store.get("run_x")!.playbook.permissions).toEqual({ onRequest: "authorize" });
      const id = permissions ? "r1" : "r2";
      remote.ask("remote-1", bash(id));
      await vi.waitFor(() => expect(PENDING(again.store.get("run_x")!).at(-1)).toMatchObject({ permission: { requestId: id } }));
      expect(remote.answers).toEqual([]);
      await again.runtime.dispose();
    }
  });
});

describe("a request of a subagent of a remote step agent", () => {
  it("is allowed on its host by an explicit authorize, once, while the step goes on", async () => {
    const { store, remote, local, run } = await started("authorize");
    remote.spawn("kid", "remote-1");
    remote.ask("kid", bash("k1"));
    await vi.waitFor(() => expect(history(store, "permission_authorized")).toHaveLength(1));
    expect(history(store, "permission_authorized")[0]).toMatch(/subagent of the step agent of "work".*permissions\.remote\.on_request: authorize/);
    // Seen again by later scans, with the answer still on its way.
    remote.agents.get("kid")!.pending.push(bash("k1") as never);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(remote.answers).toEqual([{ agentId: "kid", requestId: "k1", behavior: "allow" }]);
    expect(local.answers).toEqual([]);
    expect(run().steps.work!.status).toBe("running");
  });

  it("goes to a human by default, and the decision goes to the subagent", async () => {
    const { remote, local, gate, decide, run } = await started();
    remote.spawn("kid", "remote-1");
    remote.spawn("grandkid", "kid");
    remote.ask("grandkid", bash("k1"));
    const opened = await gate();
    expect(opened).toMatchObject({ stepId: "work", permission: { agentId: "grandkid", requestId: "k1" } });
    await decide(opened.id, "allow");
    expect(remote.answers).toEqual([{ agentId: "grandkid", requestId: "k1", behavior: "allow" }]);
    expect(local.answers).toEqual([]);
    expect(run().gates).toHaveLength(1);
  });

  it("is found past the first page", async () => {
    const { remote, gate } = await started();
    remote.state.pageSize = 2;
    for (let n = 0; n < 5; n++) remote.add(`other-${n}`);
    remote.spawn("kid", "remote-1");
    remote.ask("kid", bash("k1"));
    expect(await gate()).toMatchObject({ permission: { agentId: "kid" } });
  });

  it("is left alone when the agent is not under the step agent of this host", async () => {
    const { remote, run } = await started("authorize");
    remote.spawn("stranger", "someone");
    remote.spawn("loop-a", "loop-b");
    remote.spawn("loop-b", "loop-a");
    remote.spawn("elsewhere", "remote-1", { "paseo.parent-server-id": "srv_other" });
    for (const id of ["stranger", "loop-a", "elsewhere"]) remote.ask(id, bash(`${id}-1`));
    const scans = remote.list.mock.calls.length;
    await vi.waitFor(() => expect(remote.list.mock.calls.length).toBeGreaterThan(scans + 2));
    expect(remote.answers).toEqual([]);
    expect(run().gates).toEqual([]);
  });

  it("keeps its gate across a restart, and the decision still reaches the host", async () => {
    const { runtime, remote, local, gate, reopen } = await started();
    remote.spawn("kid", "remote-1");
    remote.ask("kid", bash("k1"));
    const opened = await gate();
    await runtime.dispose();
    const again = await reopen(() => undefined);
    await again.runtime.decideGate("run_x", opened.id, { decision: "allow", comment: null, by: "Ada", via: "panel", now: new Date().toISOString() });
    expect(remote.answers).toEqual([{ agentId: "kid", requestId: "k1", behavior: "allow" }]);
    expect(local.answers).toEqual([]);
    expect(again.store.get("run_x")!.gates).toMatchObject([{ status: "allow" }]);
  });

  it("closes its gate when it was answered on the host, or when the step's turn ends", async () => {
    const { runtime, remote, run, gate, settled } = await started();
    remote.spawn("kid", "remote-1");
    remote.ask("kid", bash("k1"));
    await gate();
    remote.agents.get("kid")!.pending = [];
    await (runtime as unknown as { sweepPermissions(scan: boolean): Promise<void> }).sweepPermissions(false);
    await vi.waitFor(() => expect(run().gates[0]!.status).toBe("dismissed"));
    remote.ask("kid", bash("k2"));
    await gate();
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(PENDING(run())).toEqual([]);
  });

  it("that only a human can answer is told once", async () => {
    const { remote, store } = await started("authorize");
    remote.spawn("kid", "remote-1");
    remote.ask("kid", { id: "q1", name: "AskUserQuestion", kind: "question" });
    await vi.waitFor(() => expect(history(store, "remote_permission")).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(history(store, "remote_permission")).toEqual([expect.stringMatching(/agent kid on host "srv_gpu" waits for a human/)]);
    expect(remote.answers).toEqual([]);
  });
});
