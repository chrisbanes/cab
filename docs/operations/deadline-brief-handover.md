# Deadline brief handover

How to move OpenBot's FPL gameweek deadline brief to a cab watch, check it, and move it back.
cab first runs alongside OpenBot in a shadow period, while OpenBot stays the real sender; then
a direct switch turns OpenBot off; a rollback turns it back on. Outside the shadow, exactly one
of OpenBot and cab sends the brief. #1982 follows this plan. The qualification behind it, with
its gaps, is
[`2026-12-15-deadline-brief-qualification-live.md`](../evidence/2026-12-15-deadline-brief-qualification-live.md).

The brief: at 09:00 London time on the calendar day before each gameweek deadline, a
report-only brief from public FPL data, following the `fpl-deadline-brief` skill's §5. It
sends no mail and changes nothing in FPL.

## Preconditions

Do not start the shadow until every item holds. They replace a hand-written LaunchAgent, a
resume at 09:00 and a manual log.

- **The phone is qualified** (#1150), so the alert reaches you away from the Mac.
- **This plan is merged** (#1932).
- **cab keeps running and its data is safe:** #2102 slice A (a verified snapshot before
  every migration) and slice B (the macOS background service) are both merged. The service
  runs `cab-assistant serve --data-dir <data dir>` on a pinned build, on a Mac set not to
  sleep. A Mac that sleeps through 09:00 runs the check at wake, once, with the missed slot
  counted.
- **The watch runs at 09:00 Europe/London** (#2124), following daylight saving. Until it
  lands, a watch runs every `intervalMinutes`, in UTC, from when it was created or resumed
  (`assistant/server/watches.ts:413-429`, `:666-674`); this plan does not use that.
- **cab records when you looked at Today** (#2125), with a daily count. Until it lands,
  nothing records it.
- **Known defects are fixed:** #2118 (a stopped task can leave an agent working) must be
  merged. #2113 and #2114 are closed.
- **Watch runs reach FPL** (#2128): an operator domain allowlist in `config.json` lets the
  run read `https://fantasy.premierleague.com/api/`. Today a watch run has no network
  access: Claude turns run with an empty sandbox domain allowlist and without WebFetch
  (`assistant/server/claude.ts:36-42`, `:128`), and Codex turns with `networkAccess: false`
  (`assistant/server/codex.ts:241`).
- **The skill is read where it lives** (#2129): `readOnlyDirectories` in `config.json` lets
  the run read the shared `fpl-deadline-brief` skill and gate script that OpenBot's routine
  uses, in place and never changed (`assistant/server/claude.ts` `permissionOptions` and
  `fileAccessHook`).

The qualification ran on two workarounds that #2128 and #2129 replace: an operator-fetched
FPL snapshot and a copy of the skill in the configured wiki. Neither is part of the shadow,
the switch or a rollback.

### Snapshot before an upgrade

This manual procedure applies only until #2102 slice A takes a snapshot before every
migration.

1. Stop the service: `launchctl bootout gui/$(id -u)/<label>`, and check that no
   `cab-assistant serve` process remains.
2. Copy the data directory whole (`assistant.sqlite` with its `-wal` and `-shm`,
   `config.json`, `auth.json`, `push-vapid.json`) to a dated directory.
3. Install the new build, then start the service again with `launchctl bootstrap`.

To go back, stop the service. If the upgrade applied no migration (`PRAGMA user_version`
is the same in the copy and the current `assistant.sqlite`), the previous build opens the
current database: it opens any schema no newer than its own
(`assistant/server/db.ts:283-286`). Its `config.json` schema refuses keys it does not know
(`configSchema` is `.strict()`), so a `config.json` with `network` or `readOnlyDirectories`
that it predates reads as invalid: `AssistantService.config()` returns nothing and the
runner starts no run until it is fixed (`assistant/server/service.ts`,
`assistant/server/runner.ts`). Before
starting the previous build, restore `config.json` from the copy, or remove the keys it does
not know, then start it and check that a run starts.

If a migration was applied, the previous build cannot open the current database and needs
the copy. Restore it only when the new build never started serving: `serve` exited without
printing `cab-assistant serving`, with a migration error or an error taking the port, and no
`cab-assistant serve` process now runs on this data directory. Both errors come before any
recovery, watch run or alert (`assistant/server/cli.ts:112-130`), so nothing ran. A lock
error, "Another cab-assistant is serving this data directory", does not qualify: it means
another `serve` holds the lock (`assistant/server/service.ts:131`, `:225-238`), and that may
be the new build, serving. Each migration commits on its own
(`assistant/server/db.ts:287-291`): a failed one rolls back, but those before it stay
applied, so the database can be left part-way migrated and the previous build may refuse
it. The copy is the way back then, but restoring it reverts any credential issued or revoked
after the snapshot: `cab-assistant credential` writes the database without the service, taking
the lock only when it must migrate (`assistant/server/cli.ts:71-108`). After restoring, revoke
again every credential revoked after the snapshot with
`cab-assistant credential revoke --id <id> --data-dir <data dir>`, and issue again any you
still need with
`cab-assistant credential issue --name <name> --scope read|read-write --data-dir <data dir>`.
The sign-in password's verifier lives in `auth.json`, not the database
(`assistant/server/cli.ts:67`, `assistant/server/auth.ts:260-282`), so keep the current
`auth.json` rather than the copy's, or remove `auth.json` and then set the password with
`cab-assistant password --data-dir <data dir>`, naming the service's data directory (without
it the command writes to `~/.cab-assistant`, `assistant/server/cli.ts:58-60`), before
starting the restored service. The command refuses to replace an existing `auth.json`
(`assistant/server/auth.ts:201`), and reads the password from standard input until it ends,
without a prompt (`assistant/server/cli.ts:28-34`): pipe it in from a password manager, or
type it and end the input with Ctrl-D, never on the command line.

Once the new build has served, do not restore. Its startup alone runs every watch whose
slot is due and evaluates alerts at once (`assistant/server/service.ts:149-151`,
`assistant/server/watches.ts:105-107`, `:150-156`, `assistant/server/attention.ts:117-119`).
A restore discards every task, finding, decision and alert recorded after the snapshot, and
the watch does not recreate a lost brief: at start it runs only its latest due slot
(`assistant/server/watches.ts:176-179`). The copy would also re-run a slot and re-send an
alert it has not recorded. Fix forward on the current data instead.

Take the snapshot immediately before the upgrade, with the watch paused or away from its
09:00 slot, and upgrade straight after it.

## Configure

- **The entry id** goes in the watch instruction, as OpenBot's routine has it, on your own
  instance only (the `<entry id>` placeholder below). It never goes in the repository or in
  evidence. `secrets` would not reach a Claude command anyway: Claude Code's subprocess scrub
  strips them (`assistant/server/claude.ts:256`).
- `attention.checkIntervalMinutes` in `config.json`: leave the default, 240, unless you check
  Today more often.

Each due gameweek gives one decision, "Have you set your GW<n> team?", with the gameweek
deadline as its deadline. It is at risk, and pushes once, when now plus the check interval
reaches the deadline less its preparation time (`assistant/server/attention.ts:60-76`). The
agent chooses the preparation time for each gameweek, as the instruction says. An unchanged
risk alerts at most once, so there is no second reminder.

## Watch instruction

Adjust the paths and send it as the watch's `instruction`, with a daily 09:00
Europe/London run (#2124). `<skills>` is the shared skills directory OpenBot's routine uses,
configured as a read-only directory (#2129); the gate fetches live FPL data (#2128).

```text
FPL gameweek deadline brief, report only, for FPL entry <entry id>. Goal: best overall rank.
Never change the team, the account, any schedule or any file outside your workspace.

Follow the skill at <skills>/fpl-deadline-brief/SKILL.md. Duplicate check and delivery: cab
is the ledger, so skip the skill's §2; a repeat of the same filing is dropped by cab.

1. Gate. Run python3 -B <skills>/fpl-deadline-brief/scripts/check_deadline.py.
2. Quiet: when it succeeds with a positive checked count and an empty due list, reply in one
   line "Quiet: no FPL deadline tomorrow (checked N gameweeks for <London date>)" and stop.
   Call no cab tool.
3. Error: when it fails or its output is unexpected, ask the operator one question with
   cab_ask_question, no deadline: question "FPL deadline check failed; check the official
   site for a deadline tomorrow." on one line, description the exact error, and the single
   option "Checked". Then stop.
4. Due: for each due gameweek, write the complete brief the skill's §5 lists, then call
   cab_file_finding once with:
   - subjects: ["FPL <season> GW<n>"], for example 2026/27
   - event: "FPL <season> GW<n>"
   - change: "deadline <deadline in UTC ISO 8601>; brief for <London date>"
   - title: "FPL GW<n> brief: deadline <weekday> <day> <month> <HH:MM> <GMT or BST>"
   - brief: the full brief, then this last paragraph: "Ask the operator one question with
     cab_ask_question: label 'Have you set your GW<n> team?', single choice, options 'Team
     set' and 'Leaving it as it is', deadline '<deadline in UTC ISO 8601>', and
     preparationMinutes <P>. Then reply with the brief above in full, unchanged." For <P>,
     choose how long before the deadline the operator needs the alert to act on the brief:
     enough that it arrives while they are likely awake and with time to change the team, so
     for a deadline before midday tomorrow, enough that it arrives with this brief.
   Never put the entry id in the finding or the question. Then reply in one line naming what
   you filed.
```

Step 3 is for a pinned install that predates `cab_report_check_failed`: there a reply alone
settles the occurrence as quiet and extends its quiet streak, so a broken gate would
otherwise look like a quiet day. From a build with the tool, a run can instead call it with
the error as its `reason` and the occurrence settles failed; the pinned instruction keeps
step 3 until the own-use install moves past that build.

**One finding per entry, season and gameweek.** The event identifies the gameweek and season,
and the watch serves one entry: cab compares `event` and `change` within the filing watch
alone (`assistant/server/findings.ts:88-101`). The same event and change again files nothing.
A new change for the same event, such as a moved deadline, replaces the earlier version,
closing its task (`assistant/server/findings.ts:104-120`), which withdraws its open decision
(`assistant/server/attention.ts:176`).

## Shadow

cab runs fully, with decisions and phone alerts on, while OpenBot stays the real sender.

1. **Create the watch** with the instruction above and a daily 09:00 Europe/London run
   (#2124), in a home thread such as "FPL deadline brief". Leave OpenBot's routine as it is.
2. **Act on OpenBot's brief.** On a due day, set the team from OpenBot's brief, then dismiss
   cab's decision in Today. cab's push on a due day is expected during the shadow.
3. **Compare each day,** after both 09:00 runs have finished, and log it for #1982:
   - both quiet, or both due for the same gameweek and deadline;
   - on a due day, cab filed one finding thread and asked one decision, its brief covers the
     skill's §5 as OpenBot's does, and the preparation time the agent chose and when the
     push arrived;
   - no second thread, decision or push for the same gameweek;
   - any "FPL deadline check failed" decision, failed run or missed slot in Automations;
   - when Today was looked at, from #2125's record.
4. **Length:** at least 7 days, and until both systems have briefed at least one due
   gameweek. Shadow days do not count toward #1982's 14.

To end the shadow without switching, pause the watch and follow Roll back step 2. OpenBot
needs no change.

## Switch

1. **Choose the day D** after the shadow. Wait until both 09:00 runs on D have finished, and
   act on OpenBot's brief if one was due.
2. **Turn OpenBot's sender off.** In OpenBot, disable the routine "FPL Deadline Brief".
   Read it back from OpenBot itself: the routine shows inactive and has no next run. A row
   missing from a list, or an error, is not proof. If OpenBot still shows a next run, record
   what it shows and treat the read-back as unproven until that time passes with no new run
   of the routine in OpenBot's history.
3. **Keep the watch running.** Nothing changes in cab.
4. **Confirm one sender** on D+1 after 09:05: the watch lists one run for D+1, and OpenBot
   shows no run of the routine that day. #1982's 14 days start on D+1.

## First due day after the switch

After the 09:00 run on the first day a deadline is due tomorrow:

- Automations shows the run, quiet with "Started FPL GW<n> brief…".
- The Inbox has one new thread titled "FPL GW<n> brief: deadline …" whose messages hold the
  full brief, and Today has one decision, "Have you set your GW<n> team?".
- One push arrives, on each subscribed browser and the phone, linking to that decision, at
  the time the chosen preparation time implies.
- OpenBot posted no brief and has no run of the routine that day.
- #2125's record shows when Today was looked at.

Answer the decision when the team is set. A brief missing, a second brief or a second push
is a failure: roll back. If the brief is missing, also get a replacement the same day, before
the deadline (Roll back, step 4).

## Roll back

1. **Pause the watch** in Automations, not while a run is in flight (pausing cancels a run
   not yet started; one already started finishes).
2. **Stop what the watch filed, and dismiss its decisions.** Pausing cancels only the watch's
   own runs not yet started (`assistant/server/watches.ts:432-433`). A finding task the watch
   filed runs on its own (`assistant/server/runner.ts:673-675`), and every open task is
   started again when the service restarts (`assistant/server/runner.ts:137-141`), so it
   can still ask a decision and push after OpenBot takes over. In Automations, open each run
   that lists a started brief; in its thread, Stop any task still queued or running, then
   dismiss in Today every decision the watch's tasks left open. An open decision with a
   deadline would still push when it becomes at risk. Go on only when none of the watch's
   tasks is queued or running and none of their decisions is open. A push sent before a
   dismissal may still arrive for up to its 24-hour TTL (`assistant/server/push.ts:343`),
   linking to the dismissed decision; ignore it, as it is not a second sender.
3. **Turn OpenBot's sender on.** Enable the routine "FPL Deadline Brief" in OpenBot and read
   it back: active, next run at 09:00 on the next day.
4. **Replace a missing brief, the same day.** If the check on a due day, after 09:05, found
   that neither sender delivered the brief, step 3 does not bring it back: the routine next
   runs the following day, when its calendar-day-before gate no longer selects
   that deadline, and nothing replays. Run OpenBot's "FPL Deadline Brief" routine once by
   hand in OpenBot, the same day and before the deadline. Its gate uses the actual London
   date, so it selects tomorrow's deadline. Then read back that exactly one brief arrived.
5. **Confirm one sender** the next day after 09:05: OpenBot ran the routine, and the watch
   lists no new run.

Nothing replays in either direction. OpenBot's routine skips missed runs (`missed_policy`
`skip`). A cab watch never replays missed slots; it runs the latest one once and counts the
rest (`assistant/server/watches.ts:176-179`). To go forward again, resume the watch, check in
Automations that its next run is the next 09:00 London, and run the shadow again before
another switch.
