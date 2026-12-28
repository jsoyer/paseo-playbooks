import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { StepHost } from "../shared/types";

type PaseoApi = PluginHandlerContext["paseo"];

/** How long opening a host's client may take before the host counts as unreachable. */
export const HOST_CONNECT_TIMEOUT_MS = 30_000;

/** A step's host could not be reached. Never answered by using the local daemon instead. */
export class HostUnreachableError extends Error {
  constructor(readonly serverId: string, cause: unknown) {
    super(`Paseo host "${serverId}" cannot be reached: ${cause instanceof Error ? cause.message : String(cause)}. Check that it is connected (list_hosts)`, { cause });
    this.name = "HostUnreachableError";
  }
}

/**
 * The daemon API of a step's host (ADR 2026-12-28-step-host): the plugin's own daemon for a step with no host, else a
 * client of that connected host, opened on first use and kept until the plugin stops (the client reconnects by itself).
 */
export class StepHosts {
  private readonly clients = new Map<string, Promise<PaseoApi>>();
  private disposed = false;

  constructor(private readonly local: () => PaseoApi, private readonly connectTimeoutMs = HOST_CONNECT_TIMEOUT_MS) {}

  async api(host: Pick<StepHost, "serverId"> | null | undefined): Promise<PaseoApi> {
    if (!host) return this.local();
    if (this.disposed) throw new HostUnreachableError(host.serverId, "the plugin is stopping");
    const known = this.clients.get(host.serverId);
    if (known) return known;
    const opening = this.connect(host.serverId);
    this.clients.set(host.serverId, opening);
    // A failed connection is not kept: the next use tries again.
    opening.catch(() => {
      if (this.clients.get(host.serverId) === opening) this.clients.delete(host.serverId);
    });
    return opening;
  }

  private async connect(serverId: string): Promise<PaseoApi> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    try {
      const opening = Promise.resolve().then(() => this.local().hosts.client(serverId));
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new Error(`no answer within ${Math.round(this.connectTimeoutMs / 1000)} s`));
        }, this.connectTimeoutMs);
      });
      // A client that arrives after the deadline, or after the plugin stopped, has no owner: close it.
      void opening.then((client) => (expired || this.disposed ? client.dispose() : undefined)).catch(() => undefined);
      return await Promise.race([opening, deadline]);
    } catch (error) {
      throw new HostUnreachableError(serverId, error);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Closes every client; a wait in flight on one of them then fails. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(clients.map(async (client) => (await client).dispose()));
  }
}
