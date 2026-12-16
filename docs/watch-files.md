# Watch files

A watch file is a portable text description of one watch: its name, its schedule and its
instruction. Use it to share a starter watch or to move one between data directories.

```
---
name: PR and review nudge
intervalMinutes: 30
requires: [gh]
---

Check my open PRs and tell me which need a reply.
```

The settings are YAML between two `---` lines; everything after the second line is the
instruction. Unknown keys, wrong types, duplicate keys, unknown or custom YAML tags and aliases are
refused, and every refusal names the field (standard YAML tags resolve, and the value must
still have the type the setting needs). A file over 64 KiB is refused.

| Setting           | Meaning                                                                         |
| ----------------- | ------------------------------------------------------------------------------- |
| `name`            | Required. One line of at most 120 characters, trimmed. Titles the watch's thread. |
| `intervalMinutes` | Run every 5 to 10080 minutes.                                                   |
| `daily`           | Run once a day at `time: "HH:MM"` in the IANA zone `timeZone`; an omitted zone, or `local`, is the importing host's. |
| `requires`        | Optional list of what the instruction expects, such as `[gh]`.                  |
| `allowedDomains`  | Optional list of hosts the runs need, such as `[api.github.com, github.com]`, each as `config.json`'s `network.allowedDomains` takes it. |

Set exactly one of `intervalMinutes` and `daily`, as in the API. A daily schedule looks like:

```
daily:
  time: "08:30"
  timeZone: Europe/London
```

Leave out `timeZone`, or write `timeZone: local`, and the watch runs in the time zone of the
host that imports it, read when the file is imported or previewed; UTC when the host reports
no IANA zone. The stored watch always names its zone, so `watch export` writes it out.

`allowedDomains` never grants anything: `config.json`'s `network.allowedDomains` alone decides
which hosts a run reaches. When it lacks a domain the file names, `watch import` and the
Automations preview say which domains to add, and `cab-assistant init` offers to add them for
a starter (see [init](init.md)). Nothing else changes `config.json`.

The instruction follows the API's rule: not blank, at most 16000 characters. It is trimmed on
import, so leading and trailing whitespace in a watch's instruction does not round-trip.

## Commands

```sh
npm run assistant -- watch import FILE [--active] [--data-dir DIR]
npm run assistant -- watch export ID [--data-dir DIR] > starter.md
```

`watch import` adds a new watch in a new thread titled `name`, created by the operator. It
is **paused** unless you pass `--active`; the thread keeps `name` as its title, also after the watch's occurrences run; resume a paused one from Automations. It prints the
watch's id and state. Each import makes a new watch, so importing the same file twice makes
two. A running `serve` picks an imported watch up on its next scheduler tick; an open web app
shows the new thread on its next load.

`watch export` prints the watch as a file. It refuses a watch that does not exist or was
removed.

## Automations

Automations has an **Import a watch** section: pick a starter, choose a file or paste text,
then **Preview**. The preview shows the name, schedule, `requires`, any `allowedDomains` that
`config.json` does not allow yet, and the instruction, or the refusal naming the field. Choose **Start paused** (the default) or **Start active**, then
**Import watch**; it opens the new watch. It parses with the same code as `watch import`.

The package ships four starters in `assistant/starters/`: a PR and review nudge, a daily
deadline brief (at 08:30 in the importing host's time zone), a dependency release watch and a price
and availability watch. Each stays quiet unless waiting costs you.

## What does not round-trip

`requires` is printed when you import (`Requires: gh`) and is not stored, so `watch export`
omits it. `allowedDomains` is not stored either: `watch import` prints the ones `config.json`
lacks, with the JSON to add. A `timeZone` left out or set to `local` is exported as the zone
it resolved to. Name, schedule and instruction round-trip: exporting an imported watch and importing
the result gives an equal watch.
