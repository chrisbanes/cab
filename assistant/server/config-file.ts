import { randomBytes } from "node:crypto";
import { link, open, rename, rm } from "node:fs/promises";

/** Writes `text` to `file` as mode 0600 through a temporary file in the same directory; with `replace` false, an existing `file` is an EEXIST error. */
export async function writeAtomic(
  file: string,
  text: string,
  replace = true,
): Promise<void> {
  const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      // The umask narrows the mode `open` asks for.
      await handle.chmod(0o600);
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await (replace ? rename : link)(temp, file);
  } finally {
    // Best effort: once the file is in place, a leftover temp name must not fail the write.
    await rm(temp, { force: true }).catch(() => {});
  }
}
