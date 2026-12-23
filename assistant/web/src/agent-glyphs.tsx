import {
  type AgentGlyph,
  agentGlyph,
  type cardFrame,
} from "./decision-presentation.js";

/** cab's own generic drawings, never a vendor's mark: their terms ask for approval first. */
const paths: Record<AgentGlyph, string> = {
  // An asterisk.
  claude: "M7 1v12M1 7h12M2.8 2.8l8.4 8.4M11.2 2.8l-8.4 8.4",
  // A prompt.
  codex: "M2 3.5 5.5 7 2 10.5M7.5 10.5H12",
  // An arrow lifting off a baseline.
  antigravity: "M7 9.5v-8M3.5 5 7 1.5 10.5 5M4 12.8h6",
  // The letter π.
  pi: "M1.5 4.3C2 3.2 2.8 2.8 4 2.8h8.5M4.8 2.8v9M9.5 2.8v7c0 1.3.6 2 2 2",
  // Curly braces.
  opencode:
    "M5 1.5c-1.4 0-2 .7-2 2v1.7C3 6.3 2.5 7 1.4 7 2.5 7 3 7.7 3 8.8v1.7c0 1.3.6 2 2 2M9 1.5c1.4 0 2 .7 2 2v1.7c0 1.1.5 1.8 1.6 1.8-1.1 0-1.6.7-1.6 1.8v1.7c0 1.3-.6 2-2 2",
  // A mouse pointer.
  cursor: "M2.2 2.2 12 5.8 7.8 7.8 5.8 12Z",
};

/** The mark before an asker's name: a known agent's glyph, else its initials. The name says who. */
export function AgentAvatar({
  frame,
}: {
  frame: Pick<ReturnType<typeof cardFrame>, "name" | "initials" | "hue">;
}) {
  const glyph = agentGlyph(frame.name);
  return glyph ? (
    <span className="agent-glyph" data-glyph={glyph} aria-hidden="true">
      <svg
        aria-hidden="true"
        viewBox="0 0 14 14"
        width="14"
        height="14"
        fill="none"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ stroke: `var(--glyph-${glyph})` }}
      >
        <path d={paths[glyph]} />
      </svg>
    </span>
  ) : (
    <span className="decision-avatar" data-hue={frame.hue} aria-hidden="true">
      {frame.initials}
    </span>
  );
}
