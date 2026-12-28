# Answer a remote step agent's permission requests

## Status

Accepted. Which policy applies is superseded by `2026-12-28-remote-permission-policy.md`; the rest stands.

Extends `2026-12-28-step-host.md`.

## Context

The daemon's permission hooks fire only for agents of the plugin's own daemon, so a remote step agent that asked for a
permission waited for someone to answer on its host. `respondToPermission` sends the answer and returns: it does not say
whether the host received it.

## Decision

- While the plugin waits for a remote turn and the agent stops for a permission, it reads the agent's
  `pendingPermissions` on its host and gives each request to the same code as a local one: a policy, its `allow` rules and
  `permission` gates (which policy: `2026-12-28-remote-permission-policy.md`). The answer goes to the agent's host.
- An answer counts once the host no longer lists the request. Until then nothing is recorded as answered.
- A gate of a remote agent is answered on the host first and decided in the run after. If the host does not confirm, the
  caller gets an error, the history says so (`permission_unanswered`) and the gate stays open. A local gate keeps its
  order: decided, then answered.
- Reading the host takes time, so everything a local decision checks in one mutation is checked again in the same turn as
  the answer is sent: the caller still manages the run, the gate is still open, the run and the step still wait. After
  that the decision is recorded whatever changed, since the agent has it.
- A request that is not pending any more on the host is never answered. That holds after a restart too: the host's list,
  not the plugin's memory, says what is left to answer.
- A gate stays open while its host cannot be reached, and the step is not given up meanwhile (its own timeout still
  applies): an agent that waits for a human has no work to lose. The gate closes when the host says the request is gone, or
  when the step stops waiting for that agent.
- Questions, plans and mode changes stay with a human, as for a local agent. The manager is told once to have them
  answered on the host.

## Consequences

- Without a `permissions.remote` block, a remote request goes to a human (`2026-12-28-remote-permission-policy.md`).
- Requests of a remote agent's own subagents are not seen: only the step agent's turn is followed. Step agents are told
  not to create agents.
- If the plugin stops between the host's confirmation and the record, the gate closes as "the request no longer exists":
  the answer was given once, but the run does not say by whom.
