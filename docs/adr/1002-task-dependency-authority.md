---
status: accepted
partially_superseded_by: [ADR-1004, ADR-1039]
---

# Treat task dependencies as a separate execution gate

Superseded in part: [ADR-1004](1004-standalone-service.md) removes the BB
Send-now exception. [ADR-1039](1039-one-agent-per-task-behind-one-inbox.md) lets an
agent add and remove local edges, though still not a blocker on its own task. The other
dependency authority rules remain in force.

Task dependencies gate cab-managed execution independently of readiness
or assignment waits. cab owns edges from local tasks, while imported GitHub
issues use GitHub's native issue relationships, including blockers outside the
selected source or cab project. This preserves one authority for each edge
and avoids turning readiness labels into dependency state or duplicating GitHub
relationships. Only the operator may mutate local edges; a scoped agent task
edit cannot lift its own blocker. Observing an external blocker grants no
execution access to its repository. BB's direct manual Send-now override remains outside cab's
enforcement boundary and must be disclosed.
