import {
  CircleAlert,
  CircleCheck,
  Circle,
  CircleX,
  type LucideIcon,
} from "lucide-react";
import { type ButtonHTMLAttributes, forwardRef, type ReactNode } from "react";
import { fullDate, shortDate } from "./date-presentation.js";
import { type InlineSegment, parseInline } from "./inline-markdown.js";
import { cn } from "./lib/utils.js";
import type { ResourceState } from "./resource.js";
import { Alert, AlertDescription } from "./ui/alert.js";
import { Badge } from "./ui/badge.js";
import { Button as PrimitiveButton } from "./ui/button.js";

export const Button = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: "primary" | "secondary" | "destructive";
  }
>(function Button({ children, variant = "primary", className, ...props }, ref) {
  return (
    <PrimitiveButton
      ref={ref}
      variant={
        variant === "primary"
          ? "default"
          : variant === "destructive"
            ? "destructive"
            : "outline"
      }
      className={cn("control", className)}
      {...props}
    >
      {children}
    </PrimitiveButton>
  );
});

const badgeTones = {
  neutral: { variant: "secondary", Icon: null },
  idle: { variant: "secondary", Icon: Circle },
  warning: { variant: "attention", Icon: CircleAlert },
  error: { variant: "destructive", Icon: CircleX },
  success: { variant: "success", Icon: CircleCheck },
} as const;

export function StatusBadge({
  children,
  tone = "neutral",
  icon,
  className,
}: {
  children: ReactNode;
  tone?: keyof typeof badgeTones;
  /** Replaces the tone's default symbol. */
  icon?: LucideIcon | undefined;
  className?: string;
}) {
  const { variant, Icon: toneIcon } = badgeTones[tone];
  const Icon = icon ?? toneIcon;
  return (
    <Badge variant={variant} className={cn("metadata", className)}>
      {Icon && <Icon aria-hidden="true" />}
      {children}
    </Badge>
  );
}

/** A time a person scans, short, with the full date and time in its title. */
export function When({ at }: { at: number }) {
  return (
    <time dateTime={new Date(at).toISOString()} title={fullDate(at)}>
      {shortDate(at, Date.now())}
    </time>
  );
}

export function ResourceStatus<T>({
  state,
  retry,
  label,
}: {
  state: ResourceState<T>;
  retry: () => void;
  label: string;
}) {
  if (state.status === "fresh") return null;
  const message =
    state.error === "not-found"
      ? `${label} not found.`
      : state.status === "loading"
        ? `Loading ${label.toLowerCase()}…`
        : state.status === "stale"
          ? state.error
            ? "Refresh failed. Showing the last fetched data."
            : "Refreshing. Showing the last fetched data."
          : state.status === "error"
            ? `${label} are unavailable. Try again.`
            : "No data loaded.";
  return (
    <Alert
      className={cn("resource-status", state.error && "resource-status-error")}
      variant={state.error ? "destructive" : "default"}
      role={state.error ? "alert" : "status"}
    >
      <AlertDescription>
        <p className="body">{message}</p>
        {state.fetchedAt && (
          <p className="metadata">
            Last fetched <When at={state.fetchedAt} />
          </p>
        )}
        {state.error && (
          <Button variant="secondary" onClick={retry}>
            Try again
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}

// biome-ignore-start lint/suspicious/noArrayIndexKey: parts of one fixed string.
const inlineNodes = (parts: readonly InlineSegment[]): ReactNode[] =>
  parts.map((part, key) => {
    if ("parts" in part) {
      const Tag = part.kind;
      return <Tag key={key}>{inlineNodes(part.parts)}</Tag>;
    }
    return part.kind === "code" ? (
      <code key={key}>{part.text}</code>
    ) : (
      part.text
    );
  });

// biome-ignore-end lint/suspicious/noArrayIndexKey: parts of one fixed string.

/**
 * Agent-written text with its inline Markdown, as React elements only. `typed`: the operator's
 * own words within it, which show as typed.
 */
export function InlineText({
  text,
  typed,
}: {
  text: string;
  typed?: readonly string[];
}) {
  const parts = parseInline(text, typed);
  if (parts.every((part) => part.kind === "text")) return text;
  // One wrapper, so a flex, grid or line-clamped container still holds one run of text.
  return <span className="inline-text">{inlineNodes(parts)}</span>;
}
