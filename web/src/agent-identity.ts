import {
  type AgentAvatar,
  agentAvatarSchema,
} from "../../src/core/agent-avatar.js";

/** The agent an item holds, as task reads and Inbox items carry it. */
export type TaskAgent = {
  profileId: string;
  name: string | null;
  avatar: AgentAvatar | null;
};

export const agentLabel = (agent: TaskAgent | null) =>
  agent ? (agent.name ?? "Name unavailable") : "No agent configured";

/** What an avatar shows: its emoji, or initials on a colour; unset, the name's first letter on gray. */
export function avatarFace(
  agent: TaskAgent | null,
): { emoji: string } | { initials: string; color: string } {
  const avatar = agent?.avatar;
  if (avatar && "emoji" in avatar) return { emoji: avatar.emoji };
  if (avatar) return { initials: avatar.initials, color: avatar.color };
  const first = new Intl.Segmenter(undefined, { granularity: "grapheme" })
    .segment(agent?.name?.trim() ?? "")
    [Symbol.iterator]()
    .next().value?.segment;
  return { initials: first ? first.toUpperCase() : "?", color: "gray" };
}

/** The avatar fields of an agent's settings form. */
export const avatarValues = (avatar: AgentAvatar | null) => ({
  avatarText: avatar
    ? "emoji" in avatar
      ? avatar.emoji
      : avatar.initials
    : "",
  avatarColor: avatar && "color" in avatar ? avatar.color : "gray",
});

/** The avatar the form describes: null when blank, undefined when it is neither form. */
export function avatarFromValues(v: {
  avatarText?: unknown;
  avatarColor?: unknown;
}): AgentAvatar | null | undefined {
  const text = String(v.avatarText ?? "").trim();
  if (!text) return null;
  const emoji = agentAvatarSchema.safeParse({ emoji: text });
  if (emoji.success) return emoji.data;
  const initials = agentAvatarSchema.safeParse({
    initials: text.toLocaleUpperCase(),
    color: String(v.avatarColor || "gray"),
  });
  return initials.success ? initials.data : undefined;
}

export const avatarDescription = (avatar: AgentAvatar | null) =>
  !avatar
    ? "none"
    : "emoji" in avatar
      ? avatar.emoji
      : `${avatar.initials} on ${avatar.color}`;
