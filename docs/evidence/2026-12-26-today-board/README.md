# Today's board: live run, 2026-12-26

Evidence for [#2340](https://github.com/chrisbanes/cab/issues/2340). The built `cab-assistant`
at commit `bb6fbe3447d681a2782ead3040f557b1464ed277`, run on its own data directory and port, with
Chromium driving the web app.

No agent turn ran: tasks were added and moved through the HTTP API with a `read-write` credential, as
a lead would. The repository names are throwaway and nothing was written to GitHub. `t3` and `gh`
were stubs named in `config.json`, so every thread read as running and no pull request was read.

## Commands

```sh
npm ci && npm run build
# DIR/config.json: claude on claude-haiku-5-5, with sources.t3 and sources.github naming the stubs
node dist/assistant/server/cli.js password --data-dir DIR < PASSWORD_FILE
node dist/assistant/server/cli.js credential issue --name "Lead bot" --scope read-write --data-dir DIR
node dist/assistant/server/cli.js repository add chrisbanes/cab-2327-throwaway-a --lead evidence-lead --data-dir DIR
node dist/assistant/server/cli.js repository add chrisbanes/cab-2327-throwaway-b --lead evidence-lead --data-dir DIR
CAB_ASSISTANT_EVIDENCE_ISOLATION=1 node dist/assistant/server/cli.js serve --port 8797 --data-dir DIR
```

Then, over `/api/assistant/v1`: `POST repository-tasks` for each task,
`POST repository-tasks/<id>/update` for each move, and `POST decisions` for one question about no
task. The service was stopped afterwards.

## What it showed

One task, "Add a dark theme toggle", moved from Up next through Building, In review and Ready to
Finished today, each move appearing on the open page without a reload. Tasks from both repositories
shared the board. The stopped task stayed in In review, where it stopped, and the held one sat at the
bottom of Up next. At 390px the page's horizontal overflow was 0.

While a question waits, plain `/today` opens it beside the board, so at 1366px the last columns
scroll into view. The moves below were taken with Needs you folded, which leaves nothing open and
gives the board the whole width.

| Desktop, 1366×768 | |
| --- | --- |
| As opened, the question beside the board | ![](desktop-0-default-question-beside-board.png) |
| Up next | ![](desktop-1-up-next.png) |
| Building | ![](desktop-2-building.png) |
| In review | ![](desktop-3-in-review.png) |
| Ready | ![](desktop-4-ready.png) |
| Finished today | ![](desktop-5-finished-today.png) |
| The stopped task opened beside the board | ![](desktop-6-task-beside-board.png) |
| Dark theme | ![](desktop-dark.png) |

| Phone, 390×844 | |
| --- | --- |
| The list, with no choice made | ![](phone-1-list-by-default.png) |
| The list's Tasks panel | ![](phone-2-list-tasks.png) |
| The board | ![](phone-3-board.png) |
| The board scrolled to its end | ![](phone-4-board-scrolled.png) |
