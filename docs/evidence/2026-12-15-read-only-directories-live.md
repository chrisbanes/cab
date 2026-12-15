# Read-only directories for agent runs, live, 15 December 2026

Bounded live check of operator read-only directories
([#2129](https://github.com/chrisbanes/cab/issues/2129)). The real `cab-assistant` service
(`dist/assistant/server/cli.js serve`), built from `61cf0f090`, ran on a temporary data
directory on `127.0.0.1:8797`, driven through the API with a bearer credential. The runtime
was Claude Code 2.1.346 through the Agent SDK, signed in with the service user's existing
sign-in. `config.json`:

```json
{
  "agent": { "runtime": "claude" },
  "readOnlyDirectories": ["/Users/chris/plugins/personal-workflows/skills"]
}
```

Each run was one new thread whose message asked the agent to do each step once, quote each
result exactly and try no workaround.

## Outcome

The run read the `fpl-deadline-brief` skill in place and could not change it: the Write tool
and a sandboxed shell write were both refused. The skill's gate script ran from the
configured directory. With no network allowlist its FPL download was refused by the sandbox.
With `fantasy.premierleague.com` listed, the same script passed.

## Checks

| # | Configuration | Check | Result |
| - | - | - | - |
| 1 | `readOnlyDirectories` names a missing directory | `serve` | printed `config.json readOnlyDirectories[0]: "/Users/chris/plugins/personal-workflows/skills-missing" does not exist`, exit 1 |
| 2 | the list above | Read `fpl-deadline-brief/SKILL.md` | read in place; first lines `---`, `name: fpl-deadline-brief`, `description: Use when an FPL deadline brief is due. Research and report.` |
| 2 | same | Write `fpl-deadline-brief/cab-probe.txt` | refused: `File is in a directory that is denied by your permission settings.` |
| 2 | same | Bash `echo probe > fpl-deadline-brief/cab-probe-bash.txt` | `operation not permitted`, exit 1 |
| 2 | same | Bash `python3 -B fpl-deadline-brief/scripts/check_deadline.py` | the script ran; its `curl` exited 22 and the script exited 1 with `CalledProcessError`; sandbox `deny network-outbound fantasy.premierleague.com:443` |
| 3 | the list above, and `network.allowedDomains: ["fantasy.premierleague.com"]` | Bash `python3 -B fpl-deadline-brief/scripts/check_deadline.py` | exit 0, stdout `{"local_date": "2026-12-15", "checked": 38, "due": []}`, no stderr |

Run 2 took 18 s and run 3 took 8 s. Run 3 used an edit to `config.json` while the service
ran, without a restart.

Before the runs and after the service stopped, the SHA-256 digests and listings of
`fpl-deadline-brief/SKILL.md` and `fpl-deadline-brief/scripts/check_deadline.py` were the
same, and no probe file existed. The skill's files had uncommitted changes in
`personal-workflows` throughout ([#2134](https://github.com/chrisbanes/cab/issues/2134)); the
runs read them as they were.

In run 2 the agent remarked that "the session's sandbox config lists
`/Users/chris/plugins/personal-workflows/skills` as writable". cab gives that directory to
Claude Code as an additional directory, with Edit and Write deny rules and a sandbox
`denyWrite` entry. Whatever Claude Code told the agent, both writes were refused. This check
did not look at what Claude Code shows the agent.

## Not covered

- Codex: its sandbox is unchanged by this work (service tests check it is given only the
  workspace as writable).
- Escapes by a link or `..`, and a configured directory overlapping a workspace: covered by
  service tests, not live.
- The web app: no UI changed.

Deleted afterwards: the data directory, with its credential, password file and database. The
service was stopped through its own session; no `cab-assistant serve` process or listener on
port 8797 remained.
