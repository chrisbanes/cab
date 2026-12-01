import { type TaskNoun, taskWords } from "./task-noun.js";

export const archivedProjectNotice = (noun: TaskNoun) =>
  `This project is archived. ${taskWords(noun).Tasks} and history are read-only. Restore keeps it paused.`;
export const projectArchiveBlockedMessage =
  "Pause the project and resolve active work before archiving. Refresh project status for details.";
export const projectDeletionWarning = (noun: TaskNoun) =>
  `Delete permanently removes this project's ${taskWords(noun).tasks}, configuration and history, and force-discards current captured worktree contents, including dirty, untracked and unpushed work. There is no undo.`;
export const projectExternalRetention =
  "Source checkouts, local and remote branches, PRs, tracker items and retained conversation archive files are kept. Cleanup can remain pending after deletion.";

export function retainedProjectLine(row: {
  codeHost: string;
  repositoryId: string | null;
  branch: string | null;
  changeRequestId: string | null;
}): string {
  return `Retained ${row.codeHost}: ${row.repositoryId ?? "repository unavailable"}; branch ${row.branch ?? "unavailable"}; PR ${row.changeRequestId ?? "none"}.`;
}
