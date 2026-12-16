---
name: PR and review nudge
intervalMinutes: 60
requires: [gh]
allowedDomains: [api.github.com, github.com]
---

Use the `gh` CLI to check the pull requests I opened and the reviews requested of me.

Tell me only about the ones where waiting costs something: a review I owe that has sat for more than a day, a PR of mine with an approved review that has not merged, a failing check on my PR, or a reviewer's question I have not answered. Name each PR with its link and say what is needed.

If nothing needs me, say so briefly and stop. Do not repeat a PR I already know about unless it has changed.
