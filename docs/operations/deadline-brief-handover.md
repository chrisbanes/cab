# Deadline brief handover

How to move OpenBot's FPL gameweek deadline brief to a cab watch, check it, and move it back.
It is reversible at every step, and at any time exactly one of OpenBot and cab sends the
brief. #1982 follows it. The qualification behind it, with its gaps, is
[`2026-12-15-deadline-brief-qualification-live.md`](../evidence/2026-12-15-deadline-brief-qualification-live.md).

The brief: at 09:00 London time on the calendar day before each gameweek deadline, a
report-only brief from public FPL data, following the `fpl-deadline-brief` skill's §5. It
sends no mail and changes nothing in FPL.

## Preconditions

Do not start until every item holds.

- **Network for watch runs.** A watch run has no network access today: Claude turns run
  with an empty sandbox domain allowlist and without WebFetch (`assistant/server/claude.ts:36-42`,
  `:128`), and Codex turns with `networkAccess: false` (`assistant/server/codex.ts:241`).
  The gate cannot read `https://fantasy.premierleague.com/api/` until that changes (gap 1 of
  the qualification record).
- **The skill is readable.** Claude's file tools read only the turn's workspace, its
  temporary base and the configured `wiki` (`assistant/server/claude.ts:136-180`). Put the
  `fpl-deadline-brief` skill directory, with `scripts/check_deadline.py`, inside the
  configured wiki, or settle gap 2 another way.
- **The phone is qualified** (#1150), so the alert reaches you away from the Mac.
- **Data is safe across upgrades.** Migrations are forward-only and take no snapshot
  (`assistant/server/db.ts:273-290`). Until #2102's snapshot-before-migration lands, stop
  the service and copy the whole data directory before every upgrade (below).
- **It keeps running.** A pinned build runs `cab-assistant serve --data-dir <data dir>` under a hand-written
  LaunchAgent (`RunAtLoad` and `KeepAlive` true) on a Mac set not to sleep. A Mac that
  sleeps through 09:00 runs the check at wake, once, with the missed slot counted.
- **Known defects are fixed:** #2118 (a stopped task can leave an agent working) must be
  merged. #2113 and #2114 are closed.

### Snapshot before an upgrade

1. Stop the service: `launchctl bootout gui/$(id -u)/<label>`, and check that no
   `cab-assistant serve` process remains.
2. Copy the data directory whole (`assistant.sqlite` with its `-wal` and `-shm`,
   `config.json`, `auth.json`, `push-vapid.json`) to a dated directory.
3. Install the new build, then start the service again with `launchctl bootstrap`.

To go back, stop the service. If the upgrade applied no migration (`PRAGMA user_version`
is the same in the copy and the current `assistant.sqlite`), start the previous build on the
current data directory: it opens any schema no newer than its own
(`assistant/server/db.ts:283-286`), and nothing is restored or lost.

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
after the snapshot: `cab-assistant credential` writes the database without the service, taking the
lock only when it must migrate (`assistant/server/cli.ts:71-108`). After restoring, revoke
again every credential revoked after the snapshot with
`cab-assistant credential revoke --id <id> --data-dir <data dir>`, and issue again any you
still need with
`cab-assistant credential issue --name <name> --scope read|read-write --data-dir <data dir>`. The
sign-in password's verifier lives in `auth.json`, not the database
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

In `config.json`:

- The entry id. On Claude, write it into the watch instruction on your own instance only
  (the `<entry id>` placeholder below): Claude Code's subprocess scrub strips `secrets` from
  its tool subprocesses (`assistant/server/claude.ts:256`), so a command cannot read them. On
  Codex, `secrets` works: `{"FPL_ENTRY_ID": "<entry id>"}` reaches its environment, reads
  redact it, and `cab_file_finding` refuses a brief that contains it; then say "the entry
  whose id is in the environment variable FPL_ENTRY_ID" in the instruction instead. The
  entry id never goes in the repository or in evidence.
- `attention.checkIntervalMinutes`: leave the default, 240, unless you check Today more often.

The watch's decision asks whether the team is set, with the gameweek deadline as its
deadline. It is at risk, and pushes once, when now plus the check interval reaches the
deadline less its preparation time (`assistant/server/attention.ts:65-76`). Use
`preparationMinutes` 2160 (36 hours): the brief lands at about 09:00 on the day before, at
most 39 hours before any deadline that day, so with the 240-minute check its decision is at
risk at once and you get one push with the brief, as OpenBot notifies once.
An unchanged risk alerts at most once, so there is no second reminder. With 30 instead, the
push comes about four and a half hours before the deadline, and only if the decision is
still open.

## Watch instruction

Adjust the paths and send it as the watch's `instruction`. It assumes the network precondition.

```text
FPL gameweek deadline brief, report only, for FPL entry <entry id>. Goal: best overall rank. Never change the team, the account, any
schedule or any file outside your workspace.

Follow the skill at <wiki>/fpl-deadline-brief/SKILL.md. Duplicate check and delivery: cab is
the ledger, so skip the skill's §2; a repeat of the same filing is dropped by cab.

1. Gate. Run python3 -B <wiki>/fpl-deadline-brief/scripts/check_deadline.py.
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
     set' and 'Leaving it as it is', deadline '<deadline in UTC ISO 8601>',
     preparationMinutes 2160. Then reply with the brief above in full, unchanged."
   Never put the entry id in the finding or the question. Then reply in one line naming what you filed.
```

Step 3 exists because a reply alone settles the occurrence as quiet and extends its quiet
streak, so a broken gate would otherwise look like a quiet day (gap 3). A repeat of the same
gameweek on the same day files nothing, and a moved deadline replaces the earlier brief and
withdraws its decision (`docs/design/assistant-api.md`, Findings).

## Switch over

A watch has no time of day. A watch that has never run first runs one interval after it is
created or resumed. A watch that has run before, resumed after its next slot has passed,
runs at once and keeps the resume time from then on (`assistant/server/watches.ts:413-429`,
`:666-674`). Switch on a day D whose gate is quiet,
that is with no deadline on D+1, so neither sender's run on D matters.

1. **Create the watch** any time before D: in the web app, open a home thread (for example
   "FPL deadline brief"), use Watch this thread with the instruction and an interval of 1440
   minutes, then **Pause** it at once. A new watch starts active with its first run 24 hours
   away (`assistant/server/watches.ts:371-378`), so pausing within that day keeps it from
   running.
2. **Let OpenBot run on D.** Wait until its 09:00 run on D has finished.
3. **Turn OpenBot's sender off.** In OpenBot, disable the routine "FPL Deadline Brief".
   Read it back from OpenBot itself: the routine shows inactive and has no next run. A row
   missing from a list, or an error, is not proof. If OpenBot still shows a next run, record
   what it shows and treat the read-back as unproven until that time passes with no new run
   of the routine in OpenBot's history.
4. **Turn cab's sender on.** Note the exact resume time.
   - A new watch, never run: resume it at 09:00–09:05 on D. Its first run is 24 hours later,
     at that time on D+1.
   - A watch that has run before (switching back after a roll back): resume it at
     09:00–09:05 on D+1. It runs at once, on D+1, and at that time from then on.
5. **Confirm one sender** on D+1 after the resume time plus a few minutes: the watch lists
   one run for D+1, quiet, and OpenBot shows no run of the routine that day.

**Daylight saving.** The interval is fixed in UTC, so on 28 March 2027 the run moves from
09:00 GMT to 10:00 BST. That is still the right London day, an hour late. To return to
09:00, after the 10:00 run on 28 March change the interval to 1380 (the next run is then 23
hours after that run, 09:00 on 29 March), and after the 29 March run change it back to 1440.
On 31 October 2027 the run moves from 09:00 BST to 08:00 GMT. After the 08:00 run that day,
change the interval to 1500 (the next run is then 25 hours after that run, 09:00 on 1
November), and after the 1 November run change it back to 1440. A changed interval sets the
next run to one interval after the latest run, or now if that has passed
(`assistant/server/watches.ts:413-429`, `:666-674`); without the change back, the run drifts
by an hour a day.

## First-day check

On the first day a deadline is due tomorrow, after the 09:00 run:

- Automations shows the run, quiet with "Started FPL GW<n> brief…", and the next run 24
  hours later.
- The Inbox has one new thread titled "FPL GW<n> brief: deadline …" whose messages hold the
  full brief, and Today has one decision, "Have you set your GW<n> team?", flagged at risk.
- One push arrived, on each subscribed browser and the phone, linking to that decision.
- OpenBot posted no brief and has no run of the routine that day.
- Note by hand when you looked at Today: cab does not record it.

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
4. **Replace a missing brief, the same day.** If the first-day check, after 09:05 on the due
   day, found that neither sender delivered the brief, step 3 does not bring it back: the
   routine next runs the following day, when its calendar-day-before gate no longer selects
   that deadline, and nothing replays. Run OpenBot's "FPL Deadline Brief" routine once by
   hand in OpenBot, the same day and before the deadline. Its gate uses the actual London
   date, so it selects tomorrow's deadline. Then read back that exactly one brief arrived.
5. **Confirm one sender** the next day after 09:05: OpenBot ran the routine, and the watch
   lists no new run.

Nothing replays in either direction. OpenBot's routine skips missed runs (`missed_policy`
`skip`). A cab watch never replays slots: resuming runs at most one occurrence, at once, with
no missed slots counted, and later ones follow the interval
([evidence, step 9](../evidence/2026-12-15-deadline-brief-qualification-live.md#journey)).
To go forward again, follow Switch over from step 2, resuming the watch on D+1 as step 4
says for a watch that has run before.
