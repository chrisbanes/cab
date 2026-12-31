/**
 * Logs an unexpected error's name, code and stack frames. Never its message, which can quote
 * request or question text.
 */
export function logUnexpected(what: string, error: unknown): void {
  const { name, code, message, stack } =
    error instanceof Error
      ? (error as NodeJS.ErrnoException)
      : ({ name: "non-Error thrown" } as Partial<NodeJS.ErrnoException>);
  // The stack opens by repeating the message, whose own lines can look like frames: cut past
  // it, and print no frames when it is no longer the message the stack was taken with.
  const at = stack && message ? stack.indexOf(message) : 0;
  const frames =
    stack && at >= 0
      ? stack
          .slice(at + (message?.length ?? 0))
          .split("\n")
          .filter((line) => /^\s+at /.test(line))
      : [];
  console.warn(
    [
      `cab-assistant: ${what}: ${name}${code ? ` (${code})` : ""}`,
      ...frames,
    ].join("\n"),
  );
}
