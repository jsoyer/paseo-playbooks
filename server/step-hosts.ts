import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { StepHost } from "../shared/types";

type PaseoApi = PluginHandlerContext["paseo"];

/** How long opening a host's client may take before the host counts as unreachable. */
export const HOST_CONNECT_TIMEOUT_MS = 30_000;

const STOPPING = "the plugin is stopping";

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
  /** Clients in use: each is closed once, by `dispose`. */
  private readonly open = new Set<PaseoApi>();
  /** Gives up each connection still opening. */
  private readonly connecting = new Set<(reason: Error) => void>();
  private disposed = false;
  private ownId: string | null = null;

  constructor(private readonly local: () => PaseoApi, private readonly connectTimeoutMs = HOST_CONNECT_TIMEOUT_MS) {}

  async api(host: Pick<StepHost, "serverId"> | null | undefined): Promise<PaseoApi> {
    if (!host) return this.local();
    if (this.disposed) throw new HostUnreachableError(host.serverId, STOPPING);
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

  /** Whether this id is the plugin's own daemon's. Throws when that cannot be read. */
  async isOwnDaemon(serverId: string): Promise<boolean> {
    this.ownId ??= (await this.local().hosts.list()).self.serverId;
    return this.ownId === serverId;
  }

  private connect(serverId: string): Promise<PaseoApi> {
    return new Promise((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        return this.connecting.delete(giveUp);
      };
      const giveUp = (reason: unknown) => {
        if (settle()) reject(new HostUnreachableError(serverId, reason));
      };
      const timer = setTimeout(() => giveUp(new Error(`no answer within ${Math.round(this.connectTimeoutMs / 1000)} s`)), this.connectTimeoutMs);
      this.connecting.add(giveUp);
      Promise.resolve().then(() => this.local().hosts.client(serverId)).then((client) => {
        if (settle()) {
          this.open.add(client);
          resolve(client);
          return undefined;
        }
        // It came after the deadline, or after the plugin stopped: nobody uses it.
        return client.dispose().catch(() => undefined);
      }, giveUp);
    });
  }

  /** Closes every open client (a wait in flight on one of them then fails) and gives up those still connecting, without waiting for them. */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const giveUp of [...this.connecting]) giveUp(new Error(STOPPING));
    const clients = [...this.open];
    this.open.clear();
    this.clients.clear();
    await Promise.allSettled(clients.map((client) => client.dispose()));
  }
}
