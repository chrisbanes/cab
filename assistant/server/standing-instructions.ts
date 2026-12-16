import { randomUUID } from "node:crypto";
import {
  ApiError,
  type AssistantAccess,
  receipted,
  validated,
} from "./assistant.js";
import {
  type AssistantStandingInstruction,
  type AssistantStandingInstructionListResponse,
  type AssistantStandingInstructionResponse,
  assistantApiVersion,
  assistantStandingInstructionListResponseSchema,
  assistantStandingInstructionResponseSchema,
  assistantStandingInstructionWithdrawSchema,
  standingInstructionLimit,
} from "./contracts.js";
import type { Database } from "./db.js";
import type { QuestionAnswers, QuestionForm } from "./questions.js";
import { sanitizeText } from "./redaction.js";

/** The one question of a standing-instruction request, and its accepting option. */
const questionId = "standing-instruction";
const give = "give";

/** The decision cab builds for an agent's request: give it, or don't. The text is the agent's. */
export function standingInstructionForm(text: string): QuestionForm {
  return {
    version: 1,
    questions: [
      {
        id: questionId,
        kind: "single-choice",
        label: "Give a standing instruction?",
        description: text,
        required: true,
        customAllowed: false,
        options: [
          {
            id: give,
            label: "Give it",
            description:
              "cab records it as active. Agents read it before acting; cab doesn't enforce it.",
          },
          {
            id: "decline",
            label: "Don't give it",
            description: "Nothing is recorded.",
          },
        ],
      },
    ],
  };
}

/**
 * Inside the transaction that records an answer to `decisionId`: when it is a standing-instruction
 * request answered "give", records the instruction as active. Any other answer records nothing.
 */
export function grantStandingInstruction(
  db: Database,
  call: {
    decisionId: string;
    answers: QuestionAnswers;
    grantedBy: string;
    now: number;
  },
): void {
  const row = db
    .prepare("SELECT standingInstruction FROM questions WHERE id = ?")
    .get(call.decisionId) as { standingInstruction: string | null } | undefined;
  if (!row?.standingInstruction) return;
  if (!call.answers[questionId]?.optionIds.includes(give)) return;
  db.prepare(
    "INSERT INTO standing_instructions (id, text, status, questionId, grantedBy, grantedAt, revision) VALUES (?, ?, 'active', ?, ?, ?, 1)",
  ).run(
    randomUUID(),
    row.standingInstruction,
    call.decisionId,
    call.grantedBy,
    call.now,
  );
}

/** Who a command came from, as a standing instruction records it. */
export function actor(access: AssistantAccess): string {
  return access.credentialId === undefined
    ? "operator"
    : `credential:${access.credentialId}`;
}

interface Row {
  id: string;
  text: string;
  status: "active" | "withdrawn";
  grantedBy: string;
  grantedAt: number;
  withdrawnBy: string | null;
  withdrawnAt: number | null;
  revision: number;
  taskId: string;
  threadId: string;
}

const selected = `SELECT s.id, s.text, s.status, s.grantedBy, s.grantedAt, s.withdrawnBy, s.withdrawnAt,
  s.revision, q.taskId, t.threadId
  FROM standing_instructions s JOIN questions q ON q.id = s.questionId JOIN tasks t ON t.id = q.taskId`;
const ordered =
  "ORDER BY s.status = 'withdrawn', s.grantedAt DESC, s.rowid DESC";

/** `text` redacted with `excluded`; null when it cannot be shown safely. */
function shownText(text: string, excluded: readonly string[] | undefined) {
  const shown = excluded ? sanitizeText(text, excluded) : undefined;
  return shown && shown.length <= standingInstructionLimit ? shown : null;
}

function shown(
  row: Row,
  excluded: readonly string[] | undefined,
): AssistantStandingInstruction {
  return {
    id: row.id,
    scope: "assistant",
    text: shownText(row.text, excluded),
    status: row.status,
    grantedBy: row.grantedBy,
    grantedAt: row.grantedAt,
    withdrawnBy: row.withdrawnBy,
    withdrawnAt: row.withdrawnAt,
    revision: row.revision,
    threadId: row.threadId,
  };
}

/**
 * Standing instructions (CONTEXT.md): rules the operator gave by accepting an agent's request.
 * cab records them and lists them to agents; it neither interprets nor enforces them.
 */
export class StandingInstructions {
  constructor(
    private readonly db: Database,
    private readonly now: () => number,
  ) {}

  /** Every standing instruction: active first, then withdrawn, newest first within each. */
  async list(
    access: AssistantAccess,
  ): Promise<AssistantStandingInstructionListResponse> {
    const rows = this.db
      .prepare(`${selected} ${ordered}`)
      .all() as unknown as Row[];
    const standingInstructions: AssistantStandingInstruction[] = [];
    for (const row of rows)
      standingInstructions.push(
        shown(row, await access.exclusions(row.taskId)),
      );
    return validated(assistantStandingInstructionListResponseSchema, {
      apiVersion: assistantApiVersion,
      standingInstructions,
    });
  }

  /**
   * Withdraws an active standing instruction at `revision`. The same `commandId` replays the
   * result; a changed request, or one already withdrawn, conflicts.
   */
  async withdraw(
    id: string,
    input: unknown,
    access: AssistantAccess,
    authorized: () => void,
  ): Promise<AssistantStandingInstructionResponse> {
    const request = assistantStandingInstructionWithdrawSchema.parse(input);
    receipted(
      this.db,
      this.now,
      request.commandId,
      { id, action: "standing-instruction-withdraw", request },
      authorized,
      () => {
        const row = this.row(id);
        if (row.status !== "active" || row.revision !== request.revision)
          throw new ApiError(409, "conflict");
        this.db
          .prepare(
            "UPDATE standing_instructions SET status = 'withdrawn', withdrawnBy = ?, withdrawnAt = ?, revision = revision + 1 WHERE id = ?",
          )
          .run(actor(access), this.now(), id);
        return { standingInstructionId: id };
      },
    );
    const row = this.row(id);
    return validated(assistantStandingInstructionResponseSchema, {
      apiVersion: assistantApiVersion,
      standingInstruction: shown(row, await access.exclusions(row.taskId)),
    });
  }

  /**
   * `cab_list_standing_instructions`: the active ones with their grant record, redacted with
   * `excluded`, as the tool's result text.
   */
  active(excluded: readonly string[] | undefined): {
    text: string;
    success: boolean;
  } {
    if (!excluded)
      return {
        success: false,
        text: "Request refused. Standing instructions can't be shown safely now; try again later.",
      };
    const rows = this.db
      .prepare(`${selected} WHERE s.status = 'active' ${ordered}`)
      .all() as unknown as Row[];
    const listed = rows.map((row) => {
      const { id, text, grantedBy, grantedAt } = shown(row, excluded);
      return {
        id,
        text: text ?? "(withheld: it can't be shown safely)",
        grantedBy,
        grantedAt: new Date(grantedAt).toISOString(),
      };
    });
    return {
      success: true,
      text: `${JSON.stringify({ standingInstructions: listed })}\ncab records standing instructions but doesn't enforce them: follow them yourself.`,
    };
  }

  private row(id: string): Row {
    const row = this.db.prepare(`${selected} WHERE s.id = ?`).get(id) as
      | Row
      | undefined;
    if (!row) throw new ApiError(404, "not-found");
    return row;
  }
}
