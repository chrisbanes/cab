# Deadline brief qualified on cab, 15 December 2026

Bounded live qualification of OpenBot's FPL gameweek deadline brief as a cab watch
([#1932](https://github.com/chrisbanes/cab/issues/1932)). The real `cab-assistant` service
(`dist/assistant/server/cli.js serve`) ran on a temporary data directory on `127.0.0.1:8791`
with a real Claude runtime. Watches were driven through the API with a bearer credential;
Today, Automations and the finding thread were read in the web app, and alerts went by Web
Push to a headed Chrome on a fresh profile. Redacted record of every run:
[`2026-12-15-deadline-brief-qualification-live.json`](2026-12-15-deadline-brief-qualification-live.json).
The handover plan that #1982 follows is
[`deadline-brief-handover.md`](../operations/deadline-brief-handover.md).

## Outcome

cab's scheduling, filing, deduplication, decision, alert and recovery mechanics carried the
brief end to end. The brief itself cannot run on cab as built: **a watch run has no network
access**, so the official gate cannot read FPL's public API. The first live occurrence ran
the official gate and got `CHECK NEEDED: urllib.error.URLError: <urlopen error Tunnel
connection failed: 403 user denied> (sandbox denied network-outbound to
fantasy.premierleague.com:443)`. Every later step read a snapshot of the official public
FPL responses that the operator fetched at 06:56 UTC and gave the run through the configured
`wiki` directory. That gap stops #1982 (gap 1 below).

## Journey

"Live" means the real service, runtime, browser and push service at the real time. "Live,
snapshot data" means the same, with FPL data from the operator's snapshot rather than
fetched by the run. "Simulated date" means the instruction told the run to treat the London
time as a past or future date; the runtime and the FPL data were still real.

| Step                            | Result                                                                      | Observation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 Scheduled wake-up             | live                                                                        | Watch created 06:57:39 UTC at a 5-minute interval; first occurrence at the 07:02:39 slot, as created + one interval. Each occurrence's task was created 25 s after its slot, by the 30-second scheduler check.                                                                                                                                                                                                                                                                                                                                                            |
| 1a Official gate, unmodified    | live                                                                        | Failed on network access (above). The occurrence settled `quiet` and counted in the quiet streak (gap 3).                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 2 Quiet check, real date        | live, snapshot data                                                         | 07:07:39 slot: `Quiet: no FPL deadline tomorrow (checked 38 gameweeks for 2026-12-15)`. No cab tool called, no task created. The watch read `quietStreak: 2`; the web app's Automations page shows the same count as "N quiet runs in a row".                                                                                                                                                                                                                                                                                                                             |
| 3 Meaningful finding            | simulated date (2026-12-18)                                                 | 07:12:39 slot, 86 s run: one `cab_file_finding` with subject and event `FPL 2026/27 GW16`, change `deadline 2026-12-19T11:00:00Z; brief for 2026-12-18`. cab started the finding in a new thread titled "FPL GW16 brief: deadline Saturday 19 December 11:00 GMT". Its task's run asked one form decision, "Have you set your GW16 team?", with options "Team set" (recommended) and "Leaving it as it is", deadline 2026-12-19 11:00 UTC and preparation 7,200 minutes, at 07:14:46. The occurrence settled `quiet` with a created task, so the quiet streak reset to 0. |
| 4 At-risk alert by Web Push     | live                                                                        | The alert row was recorded at 07:14:46.625 and Chrome listed the notification ("A decision needs you soon", tagged with the decision's `/threads/…?decision=…` link) at 07:14:46.746. Today showed the decision flagged "At risk: due 12/19/2026, 11:00:00 AM; allow 7200 min to prepare". The preparation time was a journey value chosen so that the decision was at risk on 15 December; in production the agent chooses it for each gameweek (handover plan).                                                                                                         |
| 5 Recovery after a mid-run stop | live stop and recovery; interrupted run on simulated date and snapshot data | During the 07:22:39 occurrence's run (dispatched 07:23:04), the service was sent SIGTERM at 07:23:24 and exited; no agent process outlived it. The interrupted run was the simulated 2026-12-18 brief on snapshot data. The attempt reads `failed` after 19 s. The next occurrence, real date on snapshot data, settled quiet with `recovered: true`; the web app shows "Recovered".                                                                                                                                                                                      |
| 6 Missed wake-up                | live, snapshot data                                                         | The service stayed down across the 07:27:39 and 07:32:39 slots and was started again at about 07:33:04: its startup scheduler check created the occurrence at 07:33:04.6, and the harness's check 4 s after the start command saw the service up at 07:33:08. One occurrence ran, for the latest slot (07:32:39), with `missedSlots: 1`; the web app shows "1 missed run skipped". Nothing replayed.                                                                                                                                                                      |
| 7 Repeated observation          | simulated date (2026-12-18)                                                 | The 07:17:39 occurrence ran the same simulated day and filed the same event and change. cab wrote nothing: no task, thread, decision or alert; `task_findings` kept one row; the run reported the filing changed nothing. The occurrence did not reset the quiet streak.                                                                                                                                                                                                                                                                                                  |
| 8 Restart while an alert is due | live, partial; uncertain window **open**                                    | The open, at-risk decision survived the restart (service up by 07:33:08): still one `alerts` row and one notification afterwards, so a restart after a sent alert sends none. The window cab treats as uncertain, an alert recorded but not yet sent when the service stops, was not hit: it cannot be reached deterministically from outside the process. By design such an alert is never sent (`attention.ts:180-190` records before sending; a failed send is not retried).                                                                                           |
| 9 Resume after a pause          | live, snapshot data                                                         | Paused at 07:36, resumed at 07:45:02 across two slots: one occurrence at once, at 07:45:02 with `missedSlots: 0`, and the next slot moved to 07:50:02. Resuming after a pause moves the time of day to the resume time.                                                                                                                                                                                                                                                                                                                                                   |

The decision was then dismissed through the API (the rollback step), leaving Today empty.

## Comparison with OpenBot

OpenBot's routine "FPL Deadline Brief" (Europe/London, daily at 09:00, missed runs
skipped) runs a cheap gate agent with network access. On a due day it hands a "DUE" message
to the Chief agent, which researches and posts the brief in its own thread. Its retained
state was read from a copy of OpenBot's database, made in the session scratchpad and deleted
afterwards; OpenBot was not changed.

Each cab sample ran the same brief instruction on its own watch and home thread, with the
London time set to 09:00 on the sample's date (simulated date) and the snapshot of current
public data. Comparison runs called no cab tool; they replied with the brief.

| Sample           | OpenBot (retained)                                                                                                                                                                                                       | cab (simulated date, current data)                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 26 Nov, GW12 due | **Missed.** The 09:00 run succeeded and completed its delivery but left only its prompt: no gate output, no DUE handoff and no brief anywhere. It looks like a quiet day. Cause open.                                    | GW12 brief, 6.6k characters, 79 s: deadline Friday 27 Nov 18:30 GMT, hold and bank the transfer, captain, chips with no Wildcard or Free Hit squad needed, outlook, missing coverage. |
| 30 Nov, GW13 due | Gate 09:00:34 (DUE handoff), Chief brief posted 09:07, 3.2k characters: deadline in GMT, one transfer, conditional second, XI, bench, captain and vice, chips and next six rounds. No season, no duplicate-history line. | GW13 brief, 5.7k characters, 83 s: deadline with offset, recommended one transfer, alternative two, XI, bench, chip plan with GW19 expiry, outlook, sources.                          |
| 4 Dec, GW14 due  | Gate 09:00:47, brief 09:06, 4.0k characters: one and two-transfer options, XI, chips and next five rounds. A follow-up at 09:55 used a screenshot the operator sent.                                                     | GW14 brief, 4.4k characters, 61 s: roll the transfer, alternative one transfer, XI, chips, outlook.                                                                                   |
| 11 Dec, GW15 due | Gate 09:00:22, brief 09:06, 5.2k characters: transfers table (recommended, two, hold), XI table, all four chips through GW20, chip rules, and "no verified prior GW15 brief".                                            | GW15 brief, 4.9k characters, 59 s: one transfer, alternative hold, optional second, XI, bench, each chip, outlook GW15–20, news to check, missing coverage.                           |
| 13 Dec, quiet    | Gate run 11 s, no update.                                                                                                                                                                                                | `Quiet` after 9 s.                                                                                                                                                                    |
| 14 Dec, quiet    | Gate run 5 s, no update.                                                                                                                                                                                                 | `Quiet` after 7 s.                                                                                                                                                                    |

The journey's GW16 brief (simulated 18 December) covered all six items of the skill's §5:
deadline with offset; Triple Captain plus one transfer; an alternative with its hit and
budget; XI, captain, vice and bench, marked as the GW15 squad; a chip plan through GW19
expiry; and a 4–6 gameweek outlook with uncertainties and missing coverage.

- **Coverage.** Every cab brief covered §5's six items. The recommendations cannot match
  OpenBot's: prices, injury flags and squads have moved since. The cab runs read only
  official FPL responses, so they cite no club team news or press conferences, which
  OpenBot's briefs do. Each cab brief excluded snapshot data dated after its simulated
  clock and said so.
- **Context and permissions.** OpenBot's gate agent fetches over the network; Chief has the
  entry id in its own context. A cab run has no network (gap 1), reads files only in its
  workspace, temporary base and the configured `wiki` (`claude.ts:136-180`), and was given
  the entry id in `config.json` `secrets`. No run read it: the snapshot was fetched
  beforehand. Reading it as an environment variable from a Claude tool subprocess was not
  exercised and is expected not to work, because Claude Code's subprocess scrub strips
  `secrets` (`docs/design/assistant-api.md:96-98`, `claude.ts:256`); only Codex's
  environment carries them. On Claude the entry id belongs in the watch instruction. The skill and gate
  script had to be inside the configured wiki (gap 2). `cab_file_finding` refuses a brief
  holding a secret, so the brief cites entry endpoints without the id.
- **State between runs.** OpenBot keeps a delivery record in its own threads and the skill's
  duplicate check reads it. cab's finding dedupe replaces it: the same event and change
  writes nothing (step 7), and a moved deadline is a new change that replaces the earlier
  brief and withdraws its decision.
- **Scheduling.** OpenBot runs at 09:00 London wall time and skips missed runs. A cab watch
  runs every 1,440 minutes from when it was created or resumed, in UTC, so it moves an hour
  at a DST change, and a resume after a pause runs at once (step 9, gap 4). Missed slots
  are counted, not replayed (step 6).
- **Missed or repeated notices.** OpenBot missed GW12 silently: a successful run with no
  output reads as quiet. cab has the same blind spot: an error reply settles `quiet` and
  extends the quiet streak (step 1a, gap 3). Repeats are dropped (step 7).
- **Delivery.** OpenBot posts the brief in Chief's thread about seven minutes after 09:00;
  its own notification route was not checked. cab put the brief in a finding thread and the
  decision in Today two minutes after the slot, with one Web Push while it was at risk. The
  finding task's agent did not repeat the brief as its reply, as its brief asked: the brief
  is the thread's first message, and Today's reading list shows the agent's confirmation
  (gap 5).
- **Recovery.** OpenBot's recovery was not exercised. cab's stopped run failed and the next
  slot recovered it (step 5).
- **Not compared.** A same-day GW16 comparison on 18 December stays open for #1982's
  shadow.

## Gaps that would stop #1982

No `assistant/` code changed. Gaps 1–3 are open prerequisites for #1982: not yet decided
and not filed. Gaps 4 and 6 are decided and filed.

1. **Watch runs have no network access (open prerequisite, needs code).** Claude turns run
   with the sandbox's `network: { allowedDomains: [] }` and with WebFetch and WebSearch
   disallowed (`claude.ts:36-42`, `claude.ts:128`); Codex turns run with
   `networkAccess: false` (`codex.ts:241`); `config.json` has no setting for it
   (`service.ts:28-42`). The brief's official gate and its research cannot run. This journey
   worked around it with an operator-fetched FPL snapshot placed in the configured wiki; that
   is a qualification workaround, not the plan. One option: an operator-set outbound domain
   allowlist for an agent or a watch (here `fantasy.premierleague.com`, and the club sites
   the skill cites if wanted), applied to the Claude sandbox and to Codex. **Blocks #1982.**
2. **The skill's path is not readable from Claude runs (open prerequisite).** Claude's file
   tools read only the workspace, the temporary base and the configured wiki
   (`claude.ts:136-180`), so the shared `fpl-deadline-brief` skill and its gate script are
   not readable where they live. This journey worked around it with a copy of the skill
   inside a wiki directory; that is a qualification workaround, not the plan. Whether a
   sandboxed command can read `~/plugins` was not checked. Options: a copy in the configured
   wiki, or a read-only extra directory, which needs code. **Blocks #1982.**
3. **A failed check settles as quiet (open prerequisite).** `CHECK NEEDED` settled `quiet`
   and extended the quiet streak (`watches.ts:899-915`), as OpenBot's GW12 miss looked
   quiet. The handover instruction works around it by asking a decision on error; that is a
   workaround, not a fix. One option, in code: a way for a watch run to report a failed
   check, counted as `failed`. **Blocks #1982 until decided.**
4. **No time-of-day schedule (decided: #2124).** First run is one interval after create or
   resume; a resume after a pause runs at once; DST moves the run an hour
   (`watches.ts:413-429`, `watches.ts:666-674`). #2124 runs the watch at 09:00
   Europe/London, and the handover plan requires it.
5. **The brief is not the reading item.** Today's reading list showed the finding task's
   confirmation, not the brief. Proposal: tighten the finding brief (the brief text alone,
   with the question asked first), checked in #1982's shadow; or, in code, show a finding's
   first message as its reading. Not a blocker.
6. **Preconditions still open (decided).** #2102 slices A (a verified snapshot before each
   migration) and B (the macOS background service), both P1; #2124; #2125 (recording when
   the operator looked at Today, in place of a hand-kept log); #1150 (phone); and #2118 (a
   stopped task can leave an agent working) are open. #2113 and #2114 are closed.
7. **Cost.** On Claude `sonnet`, each quiet check cost $0.18–0.21 (about 640,000 input
   tokens, 95% cached) and each brief $0.45–0.62 plus the finding task's own run. Proposal:
   a cheaper gate (a pre-check script before any agent turn), for the lead to weigh. Not a
   blocker.

## Versions and setup

- Code: `82262ded7` on `main`, built with `npm ci` and `npm run build`; `cab-assistant 0.1.0`.
- Node v26.15.0; Claude Code 2.1.346 on `PATH` with the account's own login; model `sonnet`.
  No `cab-assistant` data directory existed on this Mac (`~/.cab-assistant` absent), so the
  runtime was configured for the run; Codex (`codex-cli 0.177.4`) was not run.
- `config.json`: `agent` Claude `sonnet`, `attention.checkIntervalMinutes` 15, the entry id
  in `secrets`, `wiki` pointing at a temporary directory with a copy of the
  `fpl-deadline-brief` skill and gate script and the snapshot: `bootstrap-static`,
  `fixtures`, and the entry's history, transfers (entry field removed) and picks for
  GW11–15, fetched 2026-12-15 06:56 UTC.
- Browser: Google Chrome 159.0.8154.59, headed, a fresh persistent Playwright profile with
  `--disable-background-networking` removed; subscribed through the web app's "Turn on
  alerts" in 34.5 s. Notifications were observed with `registration.getNotifications()`,
  not in macOS Notification Center.
- Spend: $1.88 over the journey watch's seven occurrences, $2.27 over the six comparison
  runs, as the runtime reported; the finding task's run is not in either.

## Cleanup

The service was stopped by its PID (SIGTERM, exit verified) and Chrome closed by its harness.
Deleted afterwards: the data directory, the Chrome profile, the snapshot and skill copy,
the credential and password files, and the scratchpad copy of `openbot.db` with its
`-wal` and `-shm` files. Nothing in OpenBot, the installed cab or Haze instances, or the
account was changed.
