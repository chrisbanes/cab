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
- **It keeps running.** A pinned build runs `cab-assistant serve` under a hand-written
  LaunchAgent (`RunAtLoad` and `KeepAlive` true) on a Mac set not to sleep. A Mac that
  sleeps through 09:00 runs the check at wake, once, with the missed slot counted.
- **Known defects are fixed:** #2118 (a stopped task can leave an agent working) is merged.
  #2113 and #2114 are closed.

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

Otherwise the previous build needs the copy, and the copy may push a notice the current
database would never send. The service evaluates alerts as soon as it starts
(`assistant/server/attention.ts:117-119`, called from `assistant/server/service.ts:151`). It
pushes every decision that is open with a deadline, in an open task, at risk and with no
alert recorded for that deadline and preparation time (`assistant/server/attention.ts:170-192`).
A passed deadline stays at risk (`assistant/server/attention.ts:60-76`). So, restored, a
decision open in the copy without an alert pushes, at once or later, even if the current
database has since answered, dismissed or withdrawn it, alerted it or moved its deadline.
Dismissing it afterwards cannot stop a push already sent.

Before restoring, with the service stopped, list those decisions. Run this from the
directory holding both, the copy in `copy/` and the current data in `current/`:

```sh
sqlite3 -readonly copy/assistant.sqlite <<'SQL'
ATTACH 'current/assistant.sqlite' AS cur;
SELECT q.id FROM main.questions q JOIN main.tasks t ON t.id = q.taskId
WHERE q.deadline IS NOT NULL AND q.status = 'open' AND q.dismissedAt IS NULL
  AND t.state = 'open' AND q.kind != 'native'
  AND NOT EXISTS (SELECT 1 FROM main.alerts a WHERE a.decisionId = q.id
    AND a.deadline = q.deadline AND a.preparationMs = q.preparationMs)
  AND NOT EXISTS (SELECT 1 FROM cur.questions c JOIN cur.tasks ct ON ct.id = c.taskId
    WHERE c.id = q.id AND c.status = 'open' AND c.dismissedAt IS NULL AND ct.state = 'open'
      AND c.deadline = q.deadline AND c.preparationMs = q.preparationMs
      AND NOT EXISTS (SELECT 1 FROM cur.alerts ca WHERE ca.decisionId = c.id
        AND ca.deadline = c.deadline AND ca.preparationMs = c.preparationMs));
SQL
```

It lists each decision the copy would push that the current database would not send in the
same way. The first part repeats the alert query's conditions (`assistant/server/attention.ts:170-181`
and the `alerts` table, `assistant/server/db.ts:137-143`); the second drops a decision the
current database still has open with the same deadline and preparation time and no alert,
since that one pushes once either way.

- **No rows:** restoring sends no repeated or stale push. Put the copy back and start the
  previous build.
- **Any row:** do not restore this copy. Waiting does not make it safe: the copy does not
  change, a passed deadline stays at risk, and a decision answered since the snapshot is
  still open in the copy. Stay on the current build and fix forward.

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
On 31 October 2027 do the reverse with 1500.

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
the deadline (Roll back, step 5).

## Roll back

1. **Pause the watch** in Automations, not while a run is in flight (pausing cancels a run
   not yet started; one already started finishes).
2. **Dismiss any decision it left open** in Today. Pausing does not withdraw decisions, and
   an open one with a deadline would still push when it becomes at risk.
3. **Turn OpenBot's sender on.** Enable the routine "FPL Deadline Brief" in OpenBot and read
   it back: active, next run at 09:00 on the next day.
4. **Confirm one sender** the next day after 09:05: OpenBot ran the routine, and the watch
   lists no new run.
5. **Replace a missing brief.** If the due-day brief is missing, step 3 does not bring it
   back: the routine next runs the following day, when its calendar-day-before gate no
   longer selects that deadline, and nothing replays. Once you have confirmed that neither
   sender delivered it, run OpenBot's "FPL Deadline Brief" routine once by hand in OpenBot,
   the same day and before the deadline. Its gate uses the actual London date, so it selects
   tomorrow's deadline. Then read back that exactly one brief arrived.

Nothing replays in either direction. OpenBot's routine skips missed runs (`missed_policy`
`skip`). A cab watch never replays slots: resuming runs at most one occurrence, at once, with
no missed slots counted, and later ones follow the interval
([evidence, step 9](../evidence/2026-12-15-deadline-brief-qualification-live.md#journey)).
To go forward again, follow Switch over from step 2, resuming the watch on D+1 as step 4
says for a watch that has run before.
