import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RunStore } from "./store";
import { block, RESULT, setup } from "../test/step-host-fixture";

const LOCAL = "title: P\nsteps:\n  - id: work\n    role: { name: implementer }\n  - id: after\n    needs: [work]\n    role: { name: implementer }\n";
const onDisk = async (store: { dir: string }) => JSON.parse(await readFile(path.join(store.dir, "run_x.json"), "utf8")) as Record<string, unknown> & { steps: Record<string, { attempts: unknown[] }> };

describe("the version of a run with a step on another host", () => {
  it("is set when the run is created, before any attempt", async () => {
    const { store } = await setup();
    const saved = await onDisk(store);
    expect(saved.steps.work!.attempts).toEqual([]);
    expect(saved.version).toBe(2);
    expect(store.hostedRuns().map((run) => run.id)).toEqual(["run_x"]);
  });

  it("is given at the next write to a run saved without it, which goes on", async () => {
    const { runtime, remote, reopen } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.dispose();
    const next = await reopen((saved) => void ((saved as unknown as { version: number }).version = 1));
    expect(next.store.hostedRuns()).toHaveLength(1);
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(next.store.get("run_x")!.steps.work!.status).toBe("reported"));
    await vi.waitFor(async () => expect((await onDisk(next.store)).version).toBe(2));
  });

  it("stays when the playbook no longer names the host: an attempt still does", async () => {
    const { runtime, store } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await store.mutate("run_x", (run) => {
      for (const step of run.playbook.steps) delete step.agent?.host;
    });
    const again = new RunStore(store.dir);
    await again.init();
    expect(again.get("run_x")!.version).toBe(2);
  });

  it("is not given to a run without a host, which is saved with main's fields only", async () => {
    const { runtime, store } = await setup({ source: LOCAL });
    await runtime.startStep("m", "run_x", "work", "");
    const saved = await onDisk(store);
    expect(saved.version).toBe(1);
    expect(store.hostedRuns()).toEqual([]);
    expect(JSON.stringify(saved)).not.toMatch(/"(host|branch(Check)?|remoteStops|fingerprint|remote)":(?!null)/);
  });
});
