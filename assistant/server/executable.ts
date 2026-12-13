import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";

/** The first `PATH` directory's executable regular file called `name`; throws when there is none. */
export async function resolveOnPath(name: string): Promise<string> {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    // shortcut: relative and empty entries depend on the cwd; skipped, not resolved.
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, name);
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep searching.
    }
  }
  throw new Error(`${name} is not on PATH`);
}
