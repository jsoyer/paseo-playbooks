# A run with a hosted step has version 2

## Status

Accepted

## Context

A plugin older than `host` drops the field when it reads a run. It then asks its own daemon for the remote agent, finds
nothing, marks the attempt lost and starts the step again locally, next to the agent that still works on the other host.
Going back to an older version, for any reason, must not do that.

## Decision

- A run that names a host anywhere (a step, a role, a gate, an attempt) is saved with `version: 2`. All others keep `version: 1`
  and the exact fields they had.
- Older plugins accept `version: 1` only. They log `skipping unreadable run file` and leave the file alone.
- The store sets it when the run is created, before any attempt, and at every write after that. It is never taken back, since an old
  attempt still names its host. A run saved without it loads as before and gets it at its next write.
- The store keeps the ids of these runs. Looking for the host of an agent reads them only, so nothing is searched when no run has a host.

A new required field would not work: older schemas drop what they do not know.

## Consequences

Checked with `67e188a` and `310ad7f` on a store written by this version: the files of hosted runs keep the same bytes, a local run
loads in `67e188a`, no workspace is archived, no agent is created, and the runs go on once the new version is back. (`310ad7f`
refuses every run written since `managerMode: caller`, with or without a host.)

While the older version runs:

- It does not know that the run exists. Its workspace counts as free, and a fan-out or parent step waiting for it sees it as missing.
- It removes the script copies that `refresh_scripts` made for the run, as it does for any run it cannot read. Refresh them again.
- Nobody watches the remote agent. Its result is read when the new version is back.
