import { describe, expect, it, vi } from "vitest";
import { HostUnreachableError, StepHosts } from "./step-hosts";

const host = { serverId: "srv_gpu" };
const setup = (client: (serverId: string) => Promise<unknown>, timeoutMs?: number) => {
  const local = { hosts: { client: vi.fn(client) } };
  return { local, hosts: new StepHosts(() => local as never, timeoutMs) };
};

describe("StepHosts", () => {
  it("gives the local daemon without a host and never asks for a client", async () => {
    const { local, hosts } = setup(async () => ({}));
    expect(await hosts.api(null)).toBe(local);
    expect(await hosts.api(undefined)).toBe(local);
    expect(local.hosts.client).not.toHaveBeenCalled();
  });

  it("opens one client per host and closes it on dispose", async () => {
    const remote = { dispose: vi.fn(async () => undefined) };
    const { local, hosts } = setup(async () => remote);
    expect(await Promise.all([hosts.api(host), hosts.api(host)])).toEqual([remote, remote]);
    expect(local.hosts.client).toHaveBeenCalledTimes(1);
    expect(local.hosts.client).toHaveBeenCalledWith("srv_gpu");
    await hosts.dispose();
    expect(remote.dispose).toHaveBeenCalledTimes(1);
    await expect(hosts.api(host)).rejects.toThrow(HostUnreachableError);
  });

  it("names an unreachable host, and tries again on the next use", async () => {
    const remote = { dispose: async () => undefined };
    let up = false;
    const { hosts } = setup(async () => {
      if (!up) throw new Error("Host srv_gpu is offline");
      return remote;
    });
    await expect(hosts.api(host)).rejects.toThrow(/Paseo host "srv_gpu" cannot be reached: Host srv_gpu is offline/);
    up = true;
    expect(await hosts.api(host)).toBe(remote);
  });

  it("gives up on a host that does not answer, and closes a client that comes too late", async () => {
    const dispose = vi.fn(async () => undefined);
    let arrive!: (client: unknown) => void;
    const { hosts } = setup(() => new Promise((resolve) => (arrive = resolve)), 10);
    await expect(hosts.api(host)).rejects.toThrow(/cannot be reached: no answer/);
    arrive({ dispose });
    await vi.waitFor(() => expect(dispose).toHaveBeenCalled());
  });

  it("reports a daemon with no host support as unreachable instead of running locally", async () => {
    await expect(new StepHosts(() => ({}) as never).api(host)).rejects.toThrow(HostUnreachableError);
  });
});
