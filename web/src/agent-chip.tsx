import { agentLabel, avatarFace, type TaskAgent } from "./agent-identity.js";
import { cn } from "./lib/utils.js";

/** The agent's avatar, decorative beside its name. */
export function AgentAvatar({ agent }: { agent: TaskAgent | null }) {
  const face = avatarFace(agent);
  return "emoji" in face ? (
    <span className="agent-avatar" data-kind="emoji" aria-hidden="true">
      {face.emoji}
    </span>
  ) : (
    <span className="agent-avatar" data-color={face.color} aria-hidden="true">
      {face.initials}
    </span>
  );
}

/** An item's agent: its avatar and name. */
export function AgentChip({
  agent,
  className,
}: {
  agent: TaskAgent | null;
  className?: string;
}) {
  const label = agentLabel(agent);
  return (
    <span className={cn("agent-chip", className)} title={label}>
      <AgentAvatar agent={agent} />
      <span className="agent-chip-name">{label}</span>
    </span>
  );
}
