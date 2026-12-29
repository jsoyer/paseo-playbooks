# A prompt for another host is saved until that host has it

## Status

Accepted

## Context

The plugin saves an attempt, then sends its prompt. When it stopped in between, or never got the answer, the next start found an idle agent
and read its last result. For an agent with an earlier turn (`reuse_agent: true`, or a nudge) this was the result of that turn, taken as the
answer to a prompt it had never seen.

## Decision

- The prompt is saved with the attempt, in the same write: `attempt.owed` (`{ mark, text }`), and `gate.remoteDecider.owed` for a gate's
  decider. It goes once the host accepted it. This covers a first agent, a reused one, a nudge, a move to another model, a fallback and a decider.
- The text ends with a line only this prompt has, `[playbooks prompt <run>/<step>/<attempt>/<number>]`. The SDK takes an id for a
  message, but not every version gives it back with the conversation.
- While a prompt is owed, no result is accepted. Once the agent is idle its conversation is read back to the latest message with such a
  line. The prompt is there: it is no longer owed and the agent is followed as usual. It is not: it is sent, after the agents before
  it on this attempt were stopped, and the step's time starts again (`remote_prompt_resent` in the history).
- While the agent works, nothing is sent: the prompt may be about to enter the conversation. While the run is paused, neither.
- A conversation that cannot be read counts as a host that cannot be reached: tried again, and the step fails after 5 minutes.
- `nudge_step` whose answer was lost says that the plugin takes care of the message, so that the manager does not repeat it. Another
  nudge is refused until then. When the host said no, or the message never left, the step is what it was before.
- Runs saved without the mark are read as before. Local attempts have none of these fields, and their prompts no such line.

## Consequences

- Agents on other hosts see the line at the end of each message. It means nothing to them.
- Reminders to report are not saved: they follow a turn without a result, so there is none to take by mistake.
