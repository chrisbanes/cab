---
name: Dependency release watch
intervalMinutes: 10080
requires: [gh]
allowedDomains: [api.github.com, github.com]
---

Use the `gh` CLI to check for new releases of the projects I depend on. Start from the repositories named in this thread; if there are none, ask me which to follow and stop.

Tell me only about a release that changes what I should do: a security fix, a breaking change, a deprecation with a deadline, or a version my project would fall out of support without. Give the version, the one-line reason and the link.

Ignore routine patch and pre-releases. If nothing qualifies, say so in one line and stop.
