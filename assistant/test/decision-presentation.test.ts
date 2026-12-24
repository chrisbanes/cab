import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantDecision } from "../server/contracts.js";
import {
  aboutTask,
  answeredNote,
  admittedIds,
  agentGlyph,
  answeringLabel,
  cardCount,
  cardFrame,
  cardNoun,
  cardTitle,
  closedAnnouncement,
  closureNote,
  contextLine,
  collapsedFacts,
  decisionChip,
  decisionCount,
  dismissingLabel,
  earlierNote,
  lineageNote,
  moreEvidenceLabel,
  newArrivalsLabel,
  preparationNote,
  recommendedAnswer,
  recordedAnswer,
  replyNote,
  retryLabel,
  settledAnnouncement,
  settledNote,
  sourceLink,
  settledElsewhereNote,
  signOutBlockedNote,
  snoozeChoices,
  textBoundsNote,
  snoozingLabel,
  unconfirmedNote,
  undoCancelledNote,
  undoneNote,
  waitingCount,
  evidenceStatusLabels,
  keyedOptions,
  threadEntries,
  foldedSections,
  leftAnnouncement,
  todaySections,
  watchNote,
  webLink,
  withdrawalNote,
} from "../web/src/decision-presentation.js";
import type { Evidence, QuestionForm } from "../server/questions.js";
import type { AssistantRepositoryTask } from "../server/contracts.js";
import { choiceForm } from "./fixtures.js";

const decision = (
  overrides: Partial<AssistantDecision>,
): AssistantDecision => ({
  id: "00000000-0000-4000-8000-000000000001",
  threadId: "00000000-0000-4000-8000-000000000002",
  taskId: "00000000-0000-4000-8000-000000000003",
  revision: 4,
  status: "answered",
  kind: "form",
  question: "Choose the guide's audience",
  form: choiceForm,
  answers: null,
  evidence: [],
  createdAt: 1_000,
  disposedAt: 2_000,
  snoozedUntil: null,
  snoozeRevision: 0,
  deadline: null,
  preparationMinutes: 0,
  atRisk: false,
  expiresAt: null,
  withdrawReason: null,
  ...overrides,
});

test("a reply not delivered shows the answer it recorded, else how the decision ended", () => {
  assert.equal(
    recordedAnswer(
      decision({ answers: { choice: { optionIds: ["owners"], text: "" } } }),
    ),
    "Recorded answer: Team owners",
  );
  assert.equal(recordedAnswer(decision({ status: "dismissed" })), "Dismissed");
});

test("a decision settled elsewhere names what happened and the answer recorded", () => {
  assert.equal(
    settledElsewhereNote(
      decision({ answers: { choice: { optionIds: ["owners"], text: "" } } }),
    ),
    "Already answered elsewhere: Team owners. Yours was not sent.",
  );
  assert.equal(
    settledElsewhereNote(decision({ answers: null })),
    "Already answered elsewhere. Yours was not sent.",
  );
  assert.equal(
    settledElsewhereNote(decision({ status: "dismissed" })),
    "Already dismissed elsewhere. Yours was not sent.",
  );
  // A redacted decision has no form, so nothing it recorded is shown.
  assert.equal(
    settledElsewhereNote(
      decision({
        form: null,
        answers: { choice: { optionIds: ["owners"], text: "" } },
      }),
    ),
    "Already answered elsewhere. Yours was not sent.",
  );
});

test("a decision that replaces another says what was chosen there, or only that it replaces one", () => {
  const follows = {
    decisionId: "00000000-0000-4000-8000-000000000004",
    threadId: "00000000-0000-4000-8000-000000000002",
    status: "answered" as const,
    disposedAt: 2_000,
    form: choiceForm,
    answers: { choice: { optionIds: ["owners"], text: "" } },
  };
  const day = (at: number) => `day ${at}`;
  assert.equal(lineageNote(decision({}), day), null);
  // One question needs no number; several keep theirs.
  assert.equal(
    lineageNote(decision({ follows }), day),
    "Follows your day 2000 choice: Team owners",
  );
  // Own words are kept whole, even ones that look like a question number.
  assert.equal(
    lineageNote(
      decision({
        follows: {
          ...follows,
          answers: { choice: { optionIds: [], text: "Q1 · Red" } },
        },
      }),
      day,
    ),
    "Follows your day 2000 choice: Q1 · Red",
  );
  const two: QuestionForm = {
    ...choiceForm,
    questions: [
      ...choiceForm.questions,
      { ...choiceForm.questions[0]!, id: "second" },
    ],
  };
  assert.equal(
    lineageNote(
      decision({
        follows: {
          ...follows,
          form: two,
          answers: {
            ...follows.answers,
            second: { optionIds: ["members"], text: "" },
          },
        },
      }),
      day,
    ),
    "Follows your day 2000 choice: Q1 · Team owners; Q2 · Every new member",
  );
  // Withheld, dismissed, withdrawn or still open: only the link's own words.
  for (const prior of [
    { ...follows, form: null, answers: null },
    { ...follows, status: "dismissed" as const, answers: null },
    { ...follows, status: "withdrawn" as const, answers: null },
    { ...follows, status: "open" as const, disposedAt: null, answers: null },
  ])
    assert.equal(
      lineageNote(decision({ follows: prior }), day),
      "Replaces an earlier decision",
    );
});

test("a Today card's earlier line says what was chosen or written, cut to one short line", () => {
  const earlier = {
    decisionId: "00000000-0000-4000-8000-000000000004",
    disposedAt: 2_000,
    form: choiceForm,
    answers: { choice: { optionIds: ["owners"], text: "" } },
  };
  assert.equal(earlierNote(earlier), "Earlier: you chose “Team owners”,");
  const words = `${"a".repeat(70)}\nmore`;
  assert.equal(
    earlierNote({
      ...earlier,
      answers: { choice: { optionIds: [], text: words } },
    }),
    `Earlier: you answered “${"a".repeat(59)}…”,`,
  );
  assert.equal(
    earlierNote({ ...earlier, answers: {} }),
    "Earlier: you answered,",
  );
});

test("a settled decision's one line says what was chosen or written, else its status", () => {
  const answered = decision({
    status: "answered",
    form: choiceForm,
    answers: { choice: { optionIds: ["owners"], text: "" } },
  });
  assert.equal(settledNote(answered), "You chose “Team owners”,");
  assert.equal(
    settledNote({
      ...answered,
      answers: { choice: { optionIds: [], text: "Ask the owners" } },
    }),
    "You answered “Ask the owners”,",
  );
  // A withheld form or blank answer still says it was answered.
  assert.equal(settledNote({ ...answered, form: null }), "Answered,");
  assert.equal(settledNote(decision({ status: "dismissed" })), "Dismissed,");
  assert.equal(
    settledNote(decision({ status: "withdrawn", withdrawReason: "Booked" })),
    "Withdrawn: Booked,",
  );
});

test("a thread's entries keep its messages in the read's order, a moved task's older ones included, with each decision before the first message after it", () => {
  const message = (id: string, createdAt: number) => ({
    id,
    author: "agent" as const,
    text: id,
    createdAt,
    taskId: "00000000-0000-4000-8000-000000000003",
    runId: null,
  });
  const asked = (id: string, createdAt: number) => decision({ id, createdAt });
  const entries = threadEntries(
    // m3 came in with a moved task: older, yet after m2 in the thread.
    [message("m1", 10), message("m2", 30), message("m3", 5), message("m4", 50)],
    [asked("d1", 20), asked("d2", 40), asked("d3", 60)],
  );
  assert.deepEqual(
    entries.map((e) => ("message" in e ? e.message.id : e.decision.id)),
    ["m1", "d1", "m2", "m3", "d2", "m4", "d3"],
  );
});

test("a decision a watch raised names the watch by its instruction's first line, shortened", () => {
  const id = "00000000-0000-4000-8000-000000000005";
  assert.equal(watchNote(decision({})), null);
  assert.equal(
    watchNote(
      decision({ watch: { id, instruction: "Price watch\nBelow £400" } }),
    ),
    "From watch: Price watch",
  );
  assert.equal(
    watchNote(decision({ watch: { id, instruction: "a".repeat(80) } })),
    `From watch: ${"a".repeat(59)}…`,
  );
  assert.equal(
    watchNote(decision({ watch: { id, instruction: null } })),
    "From a watch",
  );
});

test("Today announces the status the service returned, not the action sent", () => {
  assert.equal(
    settledAnnouncement(
      decision({ status: "answered", question: "Which train?" }),
    ),
    "Answered “Which train?”.",
  );
  assert.equal(
    settledAnnouncement(
      decision({ status: "dismissed", question: "Which train?" }),
    ),
    "Dismissed “Which train?”.",
  );
  // A withheld card is named as withheld; a long title by its first 60 characters.
  assert.equal(
    settledAnnouncement(decision({ status: "answered", question: null })),
    "Answered “Question withheld: cab can't show it safely.”.",
  );
  assert.equal(
    settledAnnouncement(
      decision({ status: "answered", question: "x".repeat(80) }),
    ),
    `Answered “${"x".repeat(59)}…”.`,
  );
  // A replayed dismissal whose item was restored comes back open: no settled wording.
  assert.equal(settledAnnouncement(decision({ status: "open" })), null);
  assert.equal(settledAnnouncement(decision({ status: "withdrawn" })), null);
});

test("a decision's chip shows its most pressing state, with local times", () => {
  const now = new Date(2026, 11, 19, 9, 0).getTime(); // a Saturday
  const at = (day: number, hour: number, minute = 0) =>
    new Date(2026, 11, day, hour, minute).getTime();
  const chip = (
    overrides: Partial<AssistantDecision>,
    next: number | null = null,
  ) =>
    decisionChip(
      decision({ status: "open", ...overrides }),
      now,
      next,
      "en-GB",
    );
  const failed = {
    status: "failed",
    failure: "offline",
    deliveredAt: null,
    text: null,
  } as const;
  assert.deepEqual(
    chip({ reply: failed, atRisk: true, deadline: at(19, 12) }),
    {
      tone: "risk",
      words: "Reply not delivered",
      icon: "not-delivered",
    },
  );
  assert.deepEqual(chip({ atRisk: true, deadline: at(20, 11, 30) }), {
    tone: "attn",
    words: "At risk · 26h left",
    icon: "at-risk",
  });
  assert.equal(
    chip({ atRisk: true, deadline: at(19, 9, 45) })?.words,
    "At risk · 45m left",
  );
  assert.equal(
    chip({ atRisk: true, deadline: at(19, 8) })?.words,
    "At risk · overdue",
  );
  assert.deepEqual(chip({ snoozedUntil: at(19, 13), deadline: at(20, 11) }), {
    tone: "idle",
    words: "Snoozed · until 13:00",
    icon: "snoozed",
  });
  // A snoozed decision at risk shows At risk.
  assert.equal(
    chip({ snoozedUntil: at(19, 13), atRisk: true, deadline: at(19, 10) })
      ?.tone,
    "attn",
  );
  assert.deepEqual(chip({ deadline: at(19, 11) }), {
    tone: "idle",
    words: "Due 11:00",
  });
  assert.equal(chip({ deadline: at(20, 11) })?.words, "Due Sun 11:00");
  assert.equal(chip({ deadline: at(25, 11) })?.words, "Due Fri 11:00");
  // A week or more away, or before today, the weekday alone would mislead.
  assert.equal(chip({ deadline: at(26, 11) })?.words, "Due Sat 26 Dec 11:00");
  // The edge is next week's local midnight, not seven elapsed days.
  assert.equal(chip({ deadline: at(25, 23, 59) })?.words, "Due Fri 23:59");
  assert.equal(chip({ deadline: at(26, 0) })?.words, "Due Sat 26 Dec 00:00");
  assert.equal(chip({ deadline: at(26, 8) })?.words, "Due Sat 26 Dec 08:00");
  assert.equal(
    chip({ expiresAt: at(18, 18) })?.words,
    "Expires Fri 18 Dec 18:00",
  );
  assert.deepEqual(chip({ expiresAt: at(19, 18) }), {
    tone: "idle",
    words: "Expires 18:00",
  });
  assert.deepEqual(chip({}, at(19, 12, 30)), {
    tone: "idle",
    words: "Next check-in 12:30",
  });
  assert.equal(chip({}), null);
});

test("a decision's preparation note says how long it needs", () => {
  assert.equal(preparationNote(decision({})), null);
  assert.equal(
    preparationNote(decision({ preparationMinutes: 30 })),
    "Allow 30 min to prepare",
  );
});

test("snoozing offers an hour from now or 9:00 tomorrow", () => {
  const now = new Date(2026, 11, 14, 22, 30);
  assert.deepEqual(
    snoozeChoices.map(({ label, until }) => [label, until(now)]),
    [
      ["For 1 hour", new Date(2026, 11, 14, 23, 30).getTime()],
      ["Until tomorrow", new Date(2026, 11, 15, 9, 0).getTime()],
    ],
  );
});

test("a decision's reply says where delivery to its source stands, with why it failed", () => {
  const t3 = { app: "t3" as const, links: { app: null, web: null } };
  const reply = (
    status: "pending" | "delivered" | "failed",
    failure: string | null = null,
  ) => ({ status, failure, deliveredAt: null, text: null });
  assert.equal(
    replyNote({ source: t3, reply: reply("pending") }),
    "Sending reply to T3 Code",
  );
  assert.equal(
    replyNote({ source: t3, reply: reply("delivered") }),
    "Reply delivered to T3 Code",
  );
  assert.equal(
    replyNote({ source: t3, reply: reply("failed", "T3 thread not found") }),
    "Reply not delivered to T3 Code: T3 thread not found",
  );
  assert.equal(replyNote({ source: t3 }), null);
});

test("a source opens by its app link off iOS and its web address on iOS, or says no link reaches it", () => {
  const t3 = (web: string | null) =>
    ({
      source: {
        app: "t3",
        links: { app: "t3-thread://v2/env/thread", web },
      },
    }) as const;
  assert.deepEqual(sourceLink(t3(null), false), {
    name: "T3 Code",
    href: "t3-thread://v2/env/thread",
    newTab: false,
    note: null,
  });
  assert.deepEqual(sourceLink(t3(null), true), {
    name: "T3 Code",
    href: null,
    newTab: false,
    note: "No link back to T3 Code on this device",
  });
  assert.equal(
    sourceLink(t3("https://t3.example.ts.net/env/thread"), true)?.href,
    "https://t3.example.ts.net/env/thread",
  );
  const github = {
    source: {
      app: "github",
      links: { app: null, web: "https://github.com/o/r/pull/1" },
    },
  } as const;
  for (const ios of [false, true])
    assert.equal(
      sourceLink(github, ios)?.href,
      "https://github.com/o/r/pull/1",
    );
  assert.equal(sourceLink({}, false), null);
  // A web address opens beside cab whatever its scheme's case.
  for (const web of [
    "https://example.com/a",
    "HTTPS://example.com/a",
    "http://127.0.0.1/a",
  ])
    assert.equal(
      sourceLink({ source: { app: "web", links: { app: null, web } } }, false)
        ?.newTab,
      true,
    );
});

test("a card's frame names its asker, with initials, a steady hue and when it was asked", () => {
  // Local times, as the frame shows them.
  const now = new Date(2026, 11, 15, 10, 0).getTime();
  const createdAt = new Date(2026, 11, 15, 9, 5).getTime();
  const outside = {
    outside: { credentialId: "c", name: "release-bot" },
    createdAt,
  };
  const frame = cardFrame(outside, now, "en-GB");
  assert.deepEqual(frame, {
    name: "release-bot",
    initials: "RB",
    hue: frame.hue,
    asked: "09:05",
  });
  assert.ok(Number.isInteger(frame.hue) && frame.hue >= 0 && frame.hue < 9);
  // The same name always takes the same hue.
  assert.equal(cardFrame(outside, now).hue, frame.hue);
  assert.deepEqual(cardFrame({ createdAt }, now, "en-GB"), {
    name: "cab",
    initials: "CA",
    hue: cardFrame({ createdAt }, now).hue,
    asked: "09:05",
  });
});

test("an updated decision's frame says so with the update's time, and a cancelled Undo window says why", () => {
  const now = new Date(2026, 11, 15, 10, 0).getTime();
  const createdAt = new Date(2026, 11, 14, 9, 5).getTime();
  const updatedAt = new Date(2026, 11, 15, 9, 40).getTime();
  assert.equal(
    cardFrame({ createdAt, updatedAt }, now, "en-GB").asked,
    "Updated 09:40",
  );
  assert.equal(
    undoCancelledNote(decision({ status: "open" })),
    "This decision was updated, so your choice was cancelled and nothing was sent. Check it and choose again.",
  );
  assert.equal(
    undoCancelledNote(decision({ status: "answered" })),
    "This decision is no longer open, so your choice was cancelled and nothing was sent.",
  );
});

test("a card's context line is a lone question's description, never a repeat of its title", () => {
  const form = (description?: string, more = false): QuestionForm => ({
    version: 1,
    questions: [
      { ...choiceForm.questions[0]!, description },
      ...(more ? choiceForm.questions : []),
    ],
  });
  assert.equal(
    contextLine({ question: "Pick", form: form("Both have rooms.") }),
    "Both have rooms.",
  );
  assert.equal(contextLine({ question: "Pick", form: form("Pick") }), null);
  assert.equal(contextLine({ question: "Pick", form: form() }), null);
  assert.equal(contextLine({ question: "Pick", form: form("x", true) }), null);
  assert.equal(contextLine({ question: null, form: null }), null);
});

test("only a lone single-choice question with one recommended option has a recommended answer", () => {
  const [choice] = choiceForm.questions;
  assert.ok(choice && choice.kind === "single-choice");
  const form = (question: object, ...more: object[]) =>
    ({
      version: 1,
      questions: [{ ...choice, ...question }, ...more],
    }) as QuestionForm;
  assert.deepEqual(recommendedAnswer(choiceForm), {
    questionId: "choice",
    optionId: "members",
    label: "Every new member",
  });
  // Preselecting the recommended option itself changes nothing.
  assert.equal(
    recommendedAnswer(form({ preselected: ["members"] }))?.optionId,
    "members",
  );
  for (const ineligible of [
    null,
    form({ recommended: undefined }),
    form({ recommended: ["gone"] }),
    form({ recommended: ["members", "owners"] }),
    form({ preselected: ["owners"] }),
    form({ kind: "multiple-choice" }),
    form({}, { ...choice, id: "other" }),
    {
      version: 1,
      questions: [
        { id: "note", kind: "free-text", label: "Note", required: true },
      ],
    } as QuestionForm,
  ])
    assert.equal(recommendedAnswer(ineligible), null);
});

test("keys 1 to 9 choose the first nine options of a lone single-choice question only", () => {
  const [choice] = choiceForm.questions;
  assert.ok(choice && choice.kind === "single-choice");
  const options = Array.from({ length: 11 }, (_, i) => ({
    id: `o${i + 1}`,
    label: `Option ${i + 1}`,
    description: "Consequence.",
  }));
  const form = (question: object, ...more: object[]) =>
    ({
      version: 1,
      questions: [{ ...choice, ...question }, ...more],
    }) as QuestionForm;
  assert.deepEqual(keyedOptions(choiceForm), {
    questionId: "choice",
    options: [
      { id: "members", label: "Every new member" },
      { id: "owners", label: "Team owners" },
    ],
  });
  assert.deepEqual(
    keyedOptions(form({ options }))?.options.map((o) => o.id),
    ["o1", "o2", "o3", "o4", "o5", "o6", "o7", "o8", "o9"],
  );
  for (const unkeyed of [
    null,
    form({ kind: "multiple-choice" }),
    form({}, { ...choice, id: "other" }),
    {
      version: 1,
      questions: [
        { id: "note", kind: "free-text", label: "Note", required: true },
      ],
    } as QuestionForm,
  ])
    assert.equal(keyedOptions(unkeyed), null);
});

test("a fact's status is worded in text, and only http and https sources link", () => {
  assert.deepEqual(evidenceStatusLabels, {
    ok: "OK",
    warn: "Warning",
    fail: "Failed",
  });
  assert.equal(
    webLink("https://example.com/a?b=1"),
    "https://example.com/a?b=1",
  );
  assert.equal(webLink("http://example.com"), "http://example.com");
  for (const url of [
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,hi",
    "/relative",
    "",
    undefined,
  ])
    assert.equal(webLink(url), null, String(url));
});

test("a card's main element is its first four facts in the order sent, with every other item after", () => {
  const fact = (n: number) =>
    ({ kind: "fact", label: `Fact ${n}`, value: `${n}` }) as const;
  const source = (n: number) =>
    ({ kind: "source", label: `Source ${n}` }) as const;
  assert.deepEqual(collapsedFacts([]), { facts: [], rest: [] });
  assert.deepEqual(collapsedFacts([source(1)]), {
    facts: [],
    rest: [source(1)],
  });
  const four = [1, 2, 3, 4].map(fact);
  assert.deepEqual(collapsedFacts(four), { facts: four, rest: [] });
  const six = [1, 2, 3, 4, 5, 6].map(fact);
  assert.deepEqual(collapsedFacts(six), {
    facts: six.slice(0, 4),
    rest: six.slice(4),
  });
  const mixed: Evidence = [
    source(1),
    fact(1),
    fact(2),
    source(2),
    fact(3),
    fact(4),
    fact(5),
    source(3),
  ];
  assert.deepEqual(collapsedFacts(mixed), {
    facts: [1, 2, 3, 4].map(fact),
    rest: [source(1), source(2), fact(5), source(3)],
  });
});

test("a decision count is singular for one and plural otherwise", () => {
  assert.equal(decisionCount(0), "0 decisions");
  assert.equal(decisionCount(1), "1 decision");
  assert.equal(decisionCount(4), "4 decisions");
});

test("the waiting count is Today's open decisions, never a Notice, and unknown until read or after a failed read", () => {
  const read = {
    decisions: [
      decision({}),
      decision({ kind: "notice" }),
      decision({ kind: "plain" }),
    ],
  };
  assert.equal(waitingCount({ data: read, error: null }), 2);
  assert.equal(waitingCount({ data: { decisions: [] }, error: null }), 0);
  assert.equal(
    waitingCount({
      data: { decisions: [decision({ kind: "notice" })] },
      error: null,
    }),
    0,
  );
  assert.equal(waitingCount({ data: null, error: null }), null);
  assert.equal(waitingCount({ data: read, error: "unavailable" }), null);
});

test("the closure note names the next check-in, with its weekday when it is not today", () => {
  const now = new Date(2026, 11, 14, 10, 0).getTime(); // a Monday
  const next = (day: number, hour: number, minute: number) =>
    new Date(2026, 11, day, hour, minute).getTime();
  assert.equal(closureNote(null, now, "en-GB"), "Nothing needs you.");
  assert.equal(
    closureNote(next(14, 17, 30), now, "en-GB"),
    "Nothing needs you until 17:30.",
  );
  assert.equal(
    closureNote(next(15, 8, 30), now, "en-GB"),
    "Nothing needs you until Tue 08:30.",
  );
});

test("a withdrawn decision says why: its reason, that it expired, or plainly withdrawn", () => {
  const withdrawn = (overrides: Partial<AssistantDecision>) =>
    withdrawalNote(decision({ status: "withdrawn", ...overrides }));
  assert.equal(
    withdrawn({ withdrawReason: "The build passed on retry." }),
    "Withdrawn: The build passed on retry.",
  );
  assert.equal(withdrawn({ expiresAt: 2_000, disposedAt: 2_000 }), "Expired");
  // Withdrawn before its expiry, or with none.
  assert.equal(withdrawn({ expiresAt: 3_000, disposedAt: 2_000 }), "Withdrawn");
  assert.equal(withdrawn({ expiresAt: null, disposedAt: null }), "Withdrawn");
});

test("an answer is ticked once no reply is owed, and says in words that it is queued or lost to another", () => {
  const t3 = { app: "t3" as const, links: { app: null, web: null } };
  const reply = (
    status: "pending" | "delivered",
    deliveredAt: number | null,
  ) => ({ status, failure: null, deliveredAt, text: null });
  const answered = decision({
    disposedAt: 2_000,
    answers: { choice: { optionIds: ["owners"], text: "" } },
  });
  const waiting = (words: string) => ({
    ticked: false,
    words,
    delivered: false,
    at: null,
  });
  assert.deepEqual(
    answeredNote(
      { ...answered, source: t3, reply: reply("pending", null) },
      false,
    ),
    waiting("Queued to T3 Code · Team owners"),
  );
  assert.deepEqual(
    answeredNote({ ...answered, reply: reply("pending", null) }, false),
    waiting("Queued · Team owners"),
  );
  assert.deepEqual(
    answeredNote(
      { ...answered, source: t3, reply: reply("delivered", 3_000) },
      false,
    ),
    { ticked: true, words: "Team owners", delivered: true, at: 3_000 },
  );
  // No reply route, or cab's own question: never said to be delivered.
  assert.deepEqual(answeredNote({ ...answered, source: t3 }, false), {
    ticked: true,
    words: "Team owners",
    delivered: false,
    at: 2_000,
  });
  // A withheld answer shows none.
  assert.deepEqual(answeredNote(decision({ answers: null }), false), {
    ticked: true,
    words: "Answered",
    delivered: false,
    at: 2_000,
  });
  assert.deepEqual(
    answeredNote(
      { ...answered, source: t3, reply: reply("delivered", 3_000) },
      true,
    ),
    waiting("Already answered elsewhere: Team owners. Yours was not sent."),
  );
});

test("a question names its task, or the task's repository when the title isn't available", () => {
  const repositoryTask = { id: "t", repository: "octo/alpha" };
  const alpha = { name: "octo/alpha", displayName: null };
  const repositories = [
    {
      ...alpha,
      tasks: [{ id: "t", title: "Fix the sign" } as AssistantRepositoryTask],
    },
  ];
  assert.equal(aboutTask({}, repositories), null);
  assert.equal(
    aboutTask({ repositoryTask }, repositories),
    "About: Fix the sign",
  );
  for (const known of [undefined, [], [{ ...alpha, tasks: [] }]])
    assert.equal(
      aboutTask({ repositoryTask }, known),
      "About a task in octo/alpha",
    );
  assert.equal(
    aboutTask({ repositoryTask }, [
      { ...alpha, displayName: "Garden app", tasks: [] },
    ]),
    "About a task in Garden app",
  );
});

test("Today lists At risk by urgency, then Stopped on you, Holding up work, Waiting on you, Not delivered, Notices, Snoozed, Answered and Reading, leaving out empty sections", () => {
  const d = (
    id: string,
    {
      deadline = null,
      notice = false,
      ...blocks
    }: {
      deadline?: number | null;
      notice?: boolean;
      stopped?: string;
      holdsUp?: string[];
    } = {},
  ) =>
    ({
      id,
      ...blocks,
      kind: notice ? "notice" : "form",
      atRisk: deadline !== null,
      deadline,
    }) as const;
  const sections = (input: Parameters<typeof todaySections>[0]) =>
    todaySections(input).map((s) => [s.title, s.items.map((i) => i.id)]);
  const decisions = [
    d("a"),
    d("n", { notice: true }),
    d("r900", { deadline: 900 }),
    d("b"),
    d("r500", { deadline: 500 }),
    d("nr", { deadline: 700, notice: true }),
    d("h", { holdsUp: ["The release"] }),
    d("sh", { stopped: "No key", holdsUp: ["The release"] }),
    d("rs", { deadline: 950, stopped: "No key", holdsUp: ["The release"] }),
    d("st", { stopped: "No key" }),
  ];
  assert.deepEqual(
    sections({
      decisions,
      snoozed: [{ decision: d("s"), until: 1 }],
      undelivered: [d("u")],
      sent: [d("t")],
      reading: [{ messageId: "m" }],
    }),
    [
      // Earliest deadline first, a Notice at risk among them.
      ["At risk", ["r500", "nr", "r900", "rs"]],
      // One that fits several sections shows once, in the first.
      ["Stopped on you", ["sh", "st"]],
      ["Holding up work", ["h"]],
      ["Waiting on you", ["a", "b"]],
      ["Not delivered", ["u"]],
      ["Notices", ["n"]],
      ["Snoozed", ["s"]],
      ["Answered", ["t"]],
      ["Reading", ["m"]],
    ],
  );
  // Equal deadlines keep the service's order; empty sections are left out.
  assert.deepEqual(
    sections({
      decisions: [d("x", { deadline: 100 }), d("y", { deadline: 100 })],
      snoozed: [],
      undelivered: [],
      sent: [],
      reading: [],
    }),
    [["At risk", ["x", "y"]]],
  );
  assert.deepEqual(
    sections({
      decisions: [],
      snoozed: [],
      undelivered: [],
      sent: [],
      reading: [],
    }),
    [],
  );
});

test("with a repository in cab, Today lists one Needs you section, then every task by stage in one Tasks section", () => {
  const at = new Date(2026, 11, 23, 9).getTime();
  const task = (
    id: string,
    stage: AssistantRepositoryTask["stage"],
    createdAt: number,
    finishedAt: number | null = null,
  ) => ({ id, stage, createdAt, finishedAt }) as AssistantRepositoryTask;
  const question = (id: string, overrides: Partial<AssistantDecision> = {}) =>
    decision({ id, status: "open", ...overrides });
  const sections = todaySections({
    decisions: [
      question("plain"),
      question("holds", { holdsUp: ["The release"] }),
      question("stops", { stopped: "No key" }),
      question("risk", { atRisk: true, deadline: 1 }),
      question("notice", { kind: "notice" }),
    ],
    snoozed: [],
    undelivered: [question("undelivered")],
    sent: [],
    reading: [],
    repositories: [
      {
        name: "octo/alpha",
        displayName: null,
        tasks: [
          task("merging", "merging", 2),
          task("stopped", "stopped", 3),
          task("yesterday", "done", 4, at - 24 * 60 * 60_000),
          task("earlier", "done", 5, at),
          task("held", "held", 6),
        ],
      },
      {
        name: "octo/beta",
        displayName: null,
        tasks: [
          task("planning", "planning", 1),
          task("queued", "queued", 7),
          task("later", "cancelled", 8, at + 1),
        ],
      },
    ],
    day: new Date(at).toDateString(),
  });
  assert.deepEqual(
    sections.map(({ title, items }) => [title, items.map(({ id }) => id)]),
    [
      ["Needs you", ["risk", "stops", "holds", "plain"]],
      ["Not delivered", ["undelivered"]],
      [
        "Tasks",
        [
          "planning",
          "merging",
          "stopped",
          "queued",
          "held",
          "later",
          "earlier",
        ],
      ],
      ["Notices", ["notice"]],
    ],
  );
});

test("a Notice's card says what it is: its context, when it expires, who posted it, and never a decision", () => {
  const now = new Date(2026, 11, 15, 10, 0).getTime();
  const notice = decision({
    kind: "notice",
    status: "open",
    question: "Nightly backup finished",
    context: "412 GB copied.",
    form: null,
    expiresAt: new Date(2026, 11, 15, 18, 0).getTime(),
    outside: {
      credentialId: "00000000-0000-4000-8000-000000000004",
      name: "Backup bot",
    },
  });
  assert.equal(cardNoun(notice), "Notice");
  assert.equal(cardNoun(notice, "decision"), "Notice");
  assert.equal(cardNoun({ kind: "form" }), "Decision");
  assert.equal(cardNoun({ kind: "form" }, "decision"), "decision");
  assert.equal(cardTitle(notice), "Nightly backup finished");
  assert.equal(contextLine(notice), "412 GB copied.");
  assert.deepEqual(decisionChip(notice, now, null, "en-GB"), {
    tone: "idle",
    words: "Expires 18:00",
  });
  assert.equal(
    settledAnnouncement({ ...notice, status: "dismissed" }),
    "Dismissed “Nightly backup finished”.",
  );
  assert.equal(closedAnnouncement(notice), "That Notice is no longer open.");
  assert.equal(
    closedAnnouncement({ kind: "form" }),
    "That decision is no longer open.",
  );
  assert.equal(
    undoCancelledNote(notice),
    "This Notice was updated, so your choice was cancelled and nothing was sent. Check it and choose again.",
  );
  assert.equal(
    cardTitle({ kind: "notice", question: null }),
    "Notice withheld: cab can't show it safely.",
  );
  assert.equal(
    cardTitle({ kind: "form", question: null }),
    "Question withheld: cab can't show it safely.",
  );
});

test("a card count tells Notices from decisions", () => {
  const [form, notice] = [{ kind: "form" }, { kind: "notice" }] as const;
  assert.equal(cardCount([form]), "1 decision");
  assert.equal(cardCount([notice]), "1 Notice");
  assert.equal(cardCount([notice, notice]), "2 Notices");
  assert.equal(cardCount([form, notice, form]), "2 decisions, 1 Notice");
});

test("the evidence behind Today's disclosure is counted as checks", () => {
  assert.equal(moreEvidenceLabel(1), "1 more check");
  assert.equal(moreEvidenceLabel(5), "5 more checks");
});

test("the Undo bar names what waits by its first line, cut at 60 characters", () => {
  assert.equal(answeringLabel("Hold off"), "Answering “Hold off”");
  assert.equal(answeringLabel("The 9:15\nthen a taxi"), "Answering “The 9:15”");
  assert.equal(
    answeringLabel("x".repeat(61)),
    `Answering “${"x".repeat(59)}…”`,
  );
  assert.equal(answeringLabel("x".repeat(60)), `Answering “${"x".repeat(60)}”`);
  assert.equal(dismissingLabel("Ship 4.2?"), "Dismissing “Ship 4.2?”");
  assert.equal(snoozingLabel("13:00"), "Snoozing until 13:00");
  assert.equal(undoneNote, "Undone.");
});

test("an unconfirmed action says what it was, and its Retry names its kind", () => {
  assert.equal(
    unconfirmedNote("Answering “Hold off”"),
    "Answering “Hold off”: we couldn't confirm this was recorded. Retry sends the same request and never records it twice.",
  );
  assert.equal(retryLabel("answer"), "Retry answer");
  assert.equal(retryLabel("dismiss"), "Retry dismiss");
  assert.equal(retryLabel("snooze"), "Retry");
});

test("a sign-out stopped by unconfirmed actions counts them", () => {
  assert.equal(
    signOutBlockedNote(1),
    "Couldn't sign out: 1 choice isn't confirmed as recorded. Retry or discard it on its question, or in the bar at the foot of the page, then sign out.",
  );
  assert.equal(
    signOutBlockedNote(3),
    "Couldn't sign out: 3 choices aren't confirmed as recorded. Retry or discard each on its question, or in the bar at the foot of the page, then sign out.",
  );
});

test("own words outside a question's length bounds say which bound, and blank words pass", () => {
  assert.equal(textBoundsNote(1, 5, undefined), "Write at least 5 characters.");
  assert.equal(textBoundsNote(1, 2, 1), "Write at least 2 characters.");
  assert.equal(textBoundsNote(0, 5, undefined), null);
  assert.equal(textBoundsNote(5, 5, 10), null);
  assert.equal(textBoundsNote(11, 5, 10), "Keep it to 10 characters or fewer.");
  assert.equal(
    textBoundsNote(2, undefined, 1),
    "Keep it to 1 character or fewer.",
  );
  assert.equal(textBoundsNote(3, 1, undefined), null);
});

test("a known agent's glyph comes from a whole word of its name, and any other name keeps its initials", () => {
  for (const [name, glyph] of [
    ["Claude Code on laptop", "claude"],
    ["my-claude", "claude"],
    ["CODEX", "codex"],
    ["Antigravity", "antigravity"],
    ["pi", "pi"],
    ["OpenCode", "opencode"],
    ["Open Code on desk", "opencode"],
    ["Cursor agent", "cursor"],
    ["Claudette", null],
    ["Pipeline bot", null],
    ["Codexical", null],
    ["Precursor", null],
    ["Build bot", null],
    ["cab", null],
  ] as const)
    assert.equal(agentGlyph(name), glyph, name);
});

test("the button for held arrivals counts them and names any at risk", () => {
  const calm = { atRisk: false },
    risky = { atRisk: true };
  assert.equal(newArrivalsLabel([calm]), "1 new");
  assert.equal(newArrivalsLabel([risky]), "1 new, at risk");
  assert.equal(newArrivalsLabel([calm, calm, calm]), "3 new");
  assert.equal(newArrivalsLabel([calm, risky, calm]), "3 new, 1 at risk");
});

test("Today's list admits everything as it opens or once empty, and otherwise holds arrivals", () => {
  const admit = (
    shown: string[],
    open: string[],
    options: Partial<Parameters<typeof admittedIds>[2]> = {},
  ) => [
    ...admittedIds(new Set(shown), open, {
      listed: open,
      addressed: null,
      all: false,
      ...options,
    }),
  ];
  assert.deepEqual(admit(["a"], ["a", "b"], { all: true }), ["a", "b"]);
  assert.deepEqual(admit(["a"], ["b", "a"]), ["a"]);
  // An address lets in its own question alone.
  assert.deepEqual(admit(["a"], ["a", "b", "c"], { addressed: "c" }), [
    "a",
    "c",
  ]);
  // None shown is left, or the last one's Undo window hides it.
  assert.deepEqual(admit(["a"], ["b"]), ["b"]);
  assert.deepEqual(admit(["a"], ["a", "b"], { listed: ["b"] }), ["a", "b"]);
  // One that left waits when it comes back.
  assert.deepEqual(admit(["a", "b"], ["a"]), ["a"]);
  // The same set when nothing changes, so a render settles.
  const same = new Set(["a"]);
  assert.equal(
    admittedIds(same, ["a", "b"], {
      listed: ["a", "b"],
      addressed: null,
      all: false,
    }),
    same,
  );
});

test("Answered alone starts folded, and what a browser remembers is kept only where it names a section", () => {
  for (const unreadable of [null, "{", "7", "null", '{"sent":true}'])
    assert.deepEqual([...foldedSections(unreadable)], ["sent"]);
  assert.deepEqual([...foldedSections("[]")], []);
  assert.deepEqual(
    [...foldedSections('["tasks","gone",3,"needs"]')],
    ["needs", "tasks"],
  );
});

test("when the open item leaves, the line says whether another opened, the rest are folded, or none is left", () => {
  assert.equal(
    leftAnnouncement("decision", "next"),
    "Moved to the next decision.",
  );
  assert.equal(
    leftAnnouncement("reply", "folded"),
    "The other replies are in folded sections.",
  );
  assert.equal(leftAnnouncement("decision", "none"), "No decisions left.");
});
