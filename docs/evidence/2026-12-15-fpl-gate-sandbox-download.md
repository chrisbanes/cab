# FPL deadline gate in the sandbox, live, 15 December 2026

Bounded live check that the `fpl-deadline-brief` gate, which now downloads with `curl`
([#2134](https://github.com/chrisbanes/cab/issues/2134)), reads FPL `bootstrap-static` whole
inside a Claude watch run when only `fantasy.premierleague.com` is allowed
([#2128](https://github.com/chrisbanes/cab/issues/2128)). The earlier check
([`2026-12-15-network-allowlist-live.md`](2026-12-15-network-allowlist-live.md)) failed with
`IncompleteRead` in 3 of 3 runs when the gate downloaded with Python `urllib`.

## Setup

- cab `902b7beac` (`npm ci`, `npm run build`), Node.js v26.15.0, Claude Code 2.1.347 through
  the Agent SDK, signed in with the service user's existing sign-in.
- Skill read in place from `/Users/chris/plugins/personal-workflows/skills/fpl-deadline-brief`,
  last changed by personal-workflows `0b163ba91eb0c8bf782df81bd80ff59ddd4ea10c`, working tree
  clean (`git status --short` empty). SHA-256, identical before and after the runs:
  - `SKILL.md`: `92178ccc9b5eefb6e06801d8653a0e4725161f9753ec0cfc0c433fdaa1bb785e`
  - `scripts/check_deadline.py`: `5267ff6c5b646be0c8e5178bcb13fd3642b5a9beabb6f01a6c2aa70f2465b8ac`
- The real `cab-assistant serve` on a fresh temporary data directory, `127.0.0.1:8813` (free
  before and after), with `CAB_ASSISTANT_EVIDENCE_ISOLATION=1`, so the service user's Claude
  settings were not loaded and cab's allowlist was the only network list in force. Driven
  through the API with a read-write bearer credential. Haiku because the gate is a script, not
  model behaviour.

`config.json`:

```json
{
  "agent": { "runtime": "claude", "model": "claude-haiku-5-5" },
  "readOnlyDirectories": ["/Users/chris/plugins/personal-workflows/skills"],
  "network": { "allowedDomains": ["fantasy.premierleague.com"] }
}
```

One watch, every 5 minutes (the shortest interval), homed in a thread created with a message
asking for "OK" (one extra trivial run). Its instruction is the one in
[`deadline-brief-handover.md`](../operations/deadline-brief-handover.md), with `<skills>` set to
the directory above and the entry id a placeholder (`0`; the gate does not use it). The watch
was paused after its third occurrence settled.

## Outcome

The gate ran from the read-only skill directory and read FPL whole in 3 of 3 watch runs: JSON
with `checked: 38` and an empty `due` list, no `IncompleteRead` and no `CHECK NEEDED`. Each
occurrence settled quiet with no question or finding. `example.com` was refused by the sandbox
in a separate thread.

## Runs

The gate's output is quoted from each run's Claude Code transcript; cab keeps only the agent's
reply.

| #   | Duration | Gate output                                                                                     | Reply, settled                                                                 |
| --- | -------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 1   | 12.0 s   | `{"local_date": "2026-12-15", "checked": 38, "due": []}` (the agent did not echo the exit code) | `Quiet: no FPL deadline tomorrow (checked 38 gameweeks for 2026-12-15)`, quiet |
| 2   | 4.9 s    | `{"local_date": "2026-12-15", "checked": 38, "due": []}` then `exit=0`                          | same reply, quiet                                                              |
| 3   | 4.8 s    | `{"local_date": "2026-12-15", "checked": 38, "due": []}` then `exit=0`                          | same reply, quiet                                                              |

Run 1's exit code is inferred: a failing gate raises or exits non-zero without that JSON.
No deadline was due tomorrow, so the filing path was not exercised.

## Negative control

In a separate thread on the same service the agent ran
`curl -sS -o /dev/null -w '%{http_code}' https://example.com/` once (5.6 s):

```
Exit code 56
curl: (56) CONNECT tunnel failed, response 403
000
<sandbox_violations>
deny network-outbound example.com:443 (user denied)
</sandbox_violations>
```

## Not covered

- A due day: the brief, finding and decision path.
- Codex, which has no network access.
- A `sandbox.network.allowedDomains` in the service user's own settings (isolation dropped them).
- The daily 09:00 London schedule ([#2124](https://github.com/chrisbanes/cab/issues/2124)); the
  watch used an interval.

## Cleanup

The service was stopped with SIGTERM to its PID and exited; nothing listened on 8813. The data
directory (database, password verifier, credential) was deleted. Claude Code's own transcripts
of the runs stay under the service user's `~/.claude/projects`.
