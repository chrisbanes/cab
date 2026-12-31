# cab UI design foundations

The visual foundations of the cab operator web UI: direction, tokens,
typography, layout, shared components and interaction guidance. Shipped screens are
defined by the web app (`assistant/web/src/`) and its browser journey tests; this document
holds the rules that apply across them. Explore new screens in any tool; those
artboards are throwaway and are not maintained once a screen ships.

[SPEC.md](../docs/SPEC.md#operator-interface-and-human-requests) owns product
behaviour, [acceptance.md](../docs/acceptance.md#operator-ui-scenarios) owns required
evidence, and GitHub issues own delivery scope. Resolve conflicts in favour of those
contracts.

## Visual direction

A black cab with a lit roof sign: from 1100px a quiet sidebar in the page's theme beside one
bright sheet that holds the content, below that a black lacquer header (`--ink`, with a soft
sheen from the top) in light text over the same sheet, and enamelled amber for "your
turn". Soft shadows lift what can be picked up or pressed: cards, options, the selected row
and menus. Everything else stays flat, with thin lines, few boxes (section headings are plain
text, and badges appear only where a state needs one) and compact rows. Calm
surfaces, clear decisions: the next decision and its evidence get the space; navigation
metadata stays quiet.

Amber means "your turn". It fills the primary button, tints at-risk items and lights the small roof
sign on a task that needs the operator, and is never decoration. The primary action is the
only solid amber on a screen beside the roof signs. Failures and destructive actions keep the `--risk` colours. Checked
radio buttons and checkboxes are ink (`--fg`, through `accent-color`), not amber.

State colour supports meaning and never carries it alone. Every state badge pairs a
symbol and a word with its colour. Colour never establishes repair ownership,
delivery or operator attention on its own; running does not imply a repair owner,
and provider closure is never shown as success.

## Themes

Every page follows the system theme, light or dark, from its first paint and while it is
open. CSS alone does it: `:root` has `color-scheme: light dark`, and each themed token is
written once as `light-dark(<light>, <dark>)`. No script takes part, and the app offers no
theme choice. The navigation is a sidebar in the page's own theme from 1100px, and
below that a lacquer header with the dark values in both themes. A colour outside the tokens is also a
`light-dark()` pair, unless it suits both themes as it is: a shadow, a dialog's backdrop, or
a colour on a ground that is the same in both, such as ink or amber.

## Tokens

[`assistant/web/src/tokens.css`](../assistant/web/src/tokens.css) defines the tokens as CSS custom
properties and maps the shadcn names onto them. Keep this table in step with it.

| Token | Light | Dark | Purpose |
| --- | --- | --- | --- |
| `--bg` | `#FFFFFF` | `#252830` | The sheet, inputs |
| `--surface` | `#F1F1F4` | `#1D1F26` | The list beside what it opens |
| `--sunken` | `#E8E8EC` | `#16181D` | Ground a step darker than `--surface`; a switch's track |
| `--nav-hover` | `#E8E8EC` | `#2C2F38` | A sidebar row under the pointer |
| `--nav-current` | `#DCDCE2` | `#3B3E49` | The sidebar's rows for the open page and the chosen repository |
| `--row-current` | `#E8E8EC` | `#343742` | The open row in Today's list |
| `--raised` | `#F6F6F8` | `#2C2F38` | Hover, evidence and excerpt blocks |
| `--overlay` | `#FFFFFF` | `#343742` | Cards, options, selection, menus, dialogs, active tab |
| `--control` | `#FFFFFF` | `#434755` | Secondary and destructive buttons, dropdowns, the pressed side of a switch; in the dark theme a step above the cards they sit on |
| `--control-hover` | `#F1F1F4` | `#4A4E5C` | Those controls on hover |
| `--line` | `#E2E2E7` | `#3B3E49` | Hairline separators |
| `--line-strong` | `#7C7F8A` | `#8A8D99` | Text field, radio button and checkbox borders, and the edge of a segmented switch's pressed side (at least 3:1 on every ground) |
| `--fg` | `#15161B` | `#F0F1F4` | Primary text, checked radios and checkboxes |
| `--fg-2` | `#484A53` | `#BFC2CB` | Secondary text |
| `--fg-3` | `#5F616B` | `#A5A8B4` | Muted text (at least 4.5:1 on every ground) |
| `--ink` | `#11131A` | `#11131A` | The lacquer header below 1100px and a phone's tab bar, in both themes; the Undo bar |
| `--ink-sheen` | `#343843` | `#343843` | The soft light at the top of the lacquer |
| `--ink-hover` | `#343742` | `#343742` | A control's hover and open state on ink |
| `--on-ink` | `#FFFFFF` | `#FFFFFF` | Text on ink, such as the Undo bar's |
| `--accent-fill-muted-text` | `#3A2C00` | `#3A2C00` | Secondary text on amber, such as a recommended option's consequence |
| `--scrim` | `#0B0D1280` | `#0B0D1280` | Behind a phone's menu sheet and Settings' dialogs and sheets |
| `--shimmer` | `#15161B` | `#F0F1F4` | Highlight sweeping across live status text |
| `--accent-fill` | `#FBBF24` | `#FBBF24` | Primary action fill (shadcn `--primary`), the foot of the enamel |
| `--accent-fill-top` | `#FFD562` | `#FFD562` | The lit top of the enamel |
| `--accent-fill-hover` | `#F5B30B` | `#F5B30B` | Primary action fill on hover |
| `--accent-fill-border` | `#A87400` | `#C48A0A` | Primary action border (at least 3:1 on every ground) |
| `--primary-foreground` | `#11131A` | `#11131A` | Primary action text (about 11:1 on amber) |
| `--accent-edge` | `#15161B` | `#F0F1F4` | The ring round a linked decision, selected tab underline |
| `--accent-text` | `#15161B` | `#F0F1F4` | Links, Not started state text, selection marks |
| `--accent-border` | `#15161B66` | `#F0F1F466` | Accent-tinted borders |
| `--accent-soft` | `#15161B14` | `#F0F1F41F` | Not started state fill |
| `--accent-soft-border` | `#15161B40` | `#F0F1F459` | Not started state border |
| `--focus` | `#15161B` | `#F0F1F4` | 2px focus outline with 2px offset |
| `--attn` | `#7A3D00` | `#FFC64D` | Attention text: at risk, questions, approvals |
| `--attn-soft` | `#D9770624` | `#FBBF241F` | Attention fill |
| `--attn-border` | `#D9770673` | `#FBBF2459` | Attention border |
| `--risk` | `#A8123A` | `#FF9DAC` | Uncertain execution, interventions, confirmed failures, destructive actions, field errors |
| `--risk-soft` | `#E11D481A` | `#FD8FA01F` | Risk fill |
| `--risk-border` | `#E11D4873` | `#FD8FA061` | Risk border |
| `--run` | `#0B5D73` | `#7CC7B2` | Running work; cooler and quieter than `--ok` |
| `--run-soft` | `#0891B21F` | `#7CC7B21F` | Running fill |
| `--run-border` | `#0891B273` | `#7CC7B259` | Running border |
| `--ok` | `#05603F` | `#5FD3A0` | Completed results, recorded answers, confirmed saves |
| `--ok-soft` | `#0596691F` | `#5FD3A01F` | Completed fill |
| `--idle` | `#484A53` | `#BCBFC9` | Waiting, paused, queued, ready, stopped, cancelled, unknown; neutral counts |
| `--idle-soft` | `#5F616B1F` | `#BCBFC924` | Idle fill |
| `--idle-border` | `#5F616B73` | `#BCBFC959` | Idle border |
| `--glyph-claude` | `oklch(0.5 0.12 295)` | `oklch(0.78 0.11 295)` | Claude Code's glyph (at least 3:1 on every ground, as every glyph) |
| `--glyph-codex` | `oklch(0.5 0.12 250)` | `oklch(0.78 0.11 250)` | Codex's glyph |
| `--glyph-antigravity` | `oklch(0.5 0.12 190)` | `oklch(0.78 0.11 190)` | Antigravity's glyph |
| `--glyph-pi` | `oklch(0.5 0.12 350)` | `oklch(0.78 0.11 350)` | Pi's glyph |
| `--glyph-opencode` | `oklch(0.5 0.12 145)` | `oklch(0.78 0.11 145)` | OpenCode's glyph |
| `--glyph-cursor` | `oklch(0.5 0.12 112)` | `oklch(0.78 0.11 112)` | Cursor's glyph |
| `--edge` | `rgba(16, 17, 22, 0.16)` | `rgba(255, 255, 255, 0.12)` | The hairline inside a soft shadow |

Finishes built from those tokens, the same in both themes unless said:

| Token | Purpose |
| --- | --- |
| `--enamel`, `--enamel-hover` | `--accent-fill-top` running down to `--accent-fill`, and on hover from there to `--accent-fill-hover`: the primary button, the recommended option and Send |
| `--enamel-shadow` | The enamel's lit top edge and its short amber shadow |
| `--lift` | Cards, options and the selected row: a half-pixel `--edge` and a soft, close shadow |
| `--control-shadow` | Buttons and dropdowns without amber: a lit top edge, a half-pixel outline and a short shadow |
| `--sheet-shadow` | The sheet beside the sidebar, from 1100px |
| `--menu-shadow` | Menus, popovers, dialogs and the Undo bar; deeper in the dark theme |

In forced-colours mode, which drops shadows, cards, panels, menus and dialogs take a 1px border
and the open board card, the pressed side of a switch, the open thread's row and a linked decision a 2px `Highlight` one.

Below 1100px the navigation, and a phone's tab bar, have `color-scheme: dark`, so its controls take the dark values on the
lacquer in either theme; its text and outlines meet the same ratios from `--ink` to `--ink-sheen`.

Text is at least 4.5:1 on every ground it sits on, and the borders of text fields, radio buttons and checkboxes at least 3:1;
`assistant/test/theme-contrast.test.ts` checks the tokens in both themes.
State text over its soft fill is at least 4.5:1 on the page ground and on every
surface in both themes; light state text is darker than the dark theme's so amber,
rose, mint and emerald stay legible on a light ground, and run and ok stay apart by
hue as well as by symbol and word. On the dark grounds dark `--risk` is
`#FF9DAC` and dark `--idle` is `#BCBFC9` to meet it.

The cab identity is an amber taxi roof sign. The navigation (92px wide on desktop, 62px
in the phone header) and sign-in show the full "cab" roof sign
(`assistant/web/src/assets/cab-sign.svg`, the shape of `docs/assets/brand/flat.svg` in enamel
with no outline, and a small shadow on the lacquer) in
place of a text wordmark. It is the only place the app writes "cab", so it is an image
with the accessible name "cab", not decoration. The illuminated
full-word sign belongs to the README hero; the dedicated favicon uses the roof
silhouette and c without illumination. The Home Screen icons are that roof sign on white, rendered by `scripts/render-icons.mjs`. Amber retains its attention meaning in
state badges: identity uses silhouette and label, while states use a flat
badge with a symbol and a word.

Icons all come from Lucide (`lucide-react`), drawn in the text colour and hidden from
assistive technology, with 1.65px lines on Lucide's 24px grid; an icon-only button carries an
accessible name. The navigation
keeps its five destination icons. Menu, back, help and "opens elsewhere" use icons, not
text characters. A state may have an icon beside its words, never instead of them.
Section headings and Answer, Snooze and Dismiss have none. The roof sign is the only
taxi reference. Notifications set the roof-sign icon (`icon-192.png`) so no browser
substitutes its own.

Project identity uses a small square dot per project, coloured from `--accent-text`,
`--fg-2` and `--fg-3`; it is never a state colour.

Agent identity is a 20px mark before the agent's name. A known agent has a glyph: a 14px
line drawing in a 20px box, 1.6 stroke with round caps, with no tile or ground behind it.
Claude Code is an asterisk, Codex a prompt, Antigravity an arrow lifting off a baseline, Pi
the letter π, OpenCode curly braces and Cursor a mouse pointer. An agent is known when its
credential's name has its name as a whole word, in any case. cab draws the glyphs itself, as
generic symbols each in its own cab hue (the `--glyph-*` tokens), and never a vendor's logo or
brand colour: vendors' terms require approval for their logos.

Any other agent has a round avatar with one or two letters on one of nine avatar hues (gray,
red, orange, amber, green, teal, blue, violet, pink). Each hue is an OKLCH pair from its hue
angle (light ground L 0.92 with text L 0.40, dark ground L 0.36 with text L 0.93), so initials
stay legible in both themes. Neither glyph nor avatar hues carry state meaning, and both marks
are decorative: hidden from assistive technology, with the name always written beside them.

Code and evidence views take their colours from the tokens in both themes; the
changed-files tree uses `--ok` for added, `--risk` for deleted, `--accent-text` for
modified and renamed, `--fg-3` for ignored and untracked, and `--focus` for the
selected row's focus border. Diffs
render with `@pierre/diffs` in Geist Mono 12/20: syntax colouring for the common
languages in [`web/src/shiki-langs.ts`](https://github.com/chrisbanes/cab/blob/archive/legacy-task-service/web/src/shiki-langs.ts) (others render as plain text), word-level
emphasis inside changed lines, wrapped long lines and the library's light or dark
palette chosen by the active theme. Diff colour always pairs with `+`/`−` markers;
split view puts Before on the left and After on the right, and the file header names
the path with its removed and added line counts. A selected review range is
highlighted on its own side only.

### Typography, spacing and shape

The system font supplies interface text (San Francisco on Apple devices, Segoe UI on Windows),
with tabular figures everywhere, so times and counts line up. Geist Mono stays for IDs,
hashes, paths and code, bundled from `@fontsource/geist-mono`; the app requests no font from
another site. Page titles are 18/600 and task titles 20/600; section headings
15/600; task and request titles 14/500; body, rows and controls 13; request prose
14; metadata and badges 12; section labels 11 uppercase with 0.04em tracking in
`--fg-3`; code 12–13 Geist Mono with `white-space: pre` on each code line.
Identifier-heavy provenance (R2 · A-105 · 8d31c4a) is 12px muted metadata below the
plain-language state, never the headline.

| Element | Treatment |
| --- | --- |
| Badges | 20px high, 5px radius, soft fill + text in the state colour, symbol + word, with no border, so none reads as a button |
| Buttons, inputs, selects | 32px desktop, 10px radius, 10–12px side padding; at least 44px high with a touch pointer or at phone width, and buttons 44px wide. A file field holds a small secondary button |
| Text fields | `--bg` fill and a `--line-strong` border (at least 3:1), which buttons and dropdowns don't have |
| Selects | A secondary button with a pair of `--fg-2` chevrons, opening the system's own menu |
| Segmented switch | Two or more buttons on one `--sunken` track with a hairline `--edge`; the pressed one is a secondary button with a `--line-strong` edge (at least 3:1 against the track), since its glyph alone doesn't say it is chosen; the others plain `--fg-2` text |
| Radio buttons, checkboxes | Native, checked in ink through `accent-color: var(--fg)`. A question's options draw their own: 20px, a 1.5px `--line-strong` outline (at least 3:1), a radio filled with an ink ring and a checkbox with ink fill and a Lucide `Check` when chosen; the input keeps its role and state |
| On/off switch | A checkbox with `role="switch"`, after its label, for a setting that saves as it is pressed: 34 × 20px, `--line-strong` off and `--fg` on, a `--bg` knob. In a form with a Save button it stays a checkbox |
| Primary button | `--enamel` fill with `--enamel-shadow`, `--primary-foreground` text, 1px `--accent-fill-border` border; one per view |
| Secondary button | `--control` fill and `--control-shadow`, no border, `--control-hover` on hover. Its words or glyph mark it as a control, so its edge needs no 3:1 |
| Ghost button | `--fg-2` text, with a glyph where it adds something, and no fill or border at rest; `--raised` on hover. For Cancel and the lesser of two actions |
| Icon buttons | Icon-only buttons and tools (the thread pin, Collapse thread list, Today's icon tools): 28px square, 16px Lucide glyph in `--fg-2`, no fill or border at rest, `--raised` on hover, the 2px `--focus` outline on keyboard focus. A pressed one (a pinned thread) turns its glyph `--fg`. With a touch pointer or at phone width the tap target grows to 44px square and stays transparent. The message bar's round Send is not one |
| Destructive button | A secondary button with `--risk` text and a `--risk-soft` fill on hover, never solid red |
| Panels, cards, dialogs | 12px radius, 14px for dialogs (18px on the top corners of Settings' phone sheets, square at the screen's edge), `--overlay` fill, `--lift` and no border; header row separated by a hairline. The operator's own messages are flat on `--raised` |
| Evidence blocks | `--raised` fill, 10px radius |
| Keyboard keys | 18px high, 4px radius, `--bg` fill, mono 11px |
| Selection in lists | `--row-current` in Today, elsewhere `--overlay` and `--lift`, with no side stripe; tabs use a 2px underline |
| Menus and dialogs | `--overlay` with `--menu-shadow`, 14px radius, no border |

Times a person scans (list rows, moves, run origins) are short, from
`date-presentation.ts`: the time alone today (8:41 PM on a 12-hour clock, with no leading
zero; 08:41 on a 24-hour one), the day and short month earlier this year (12 Dec), and the
year too for another year. The full date and time stay in the `<time>` element's `title`.

The Threads list gives a thread's open decisions a neutral badge and shows none for zero;
amber is kept for a thread with a decision at risk, which the list does not yet report.
Thread titles are not underlined at rest, and underline on hover; keyboard focus keeps
its outline.

Inline Markdown in agent-written text keeps the size, colour and wrapping of the text around it:
bold is 600, emphasis italic, and a code span Geist Mono at 0.92em on `--sunken` with a 5px radius
and 0.25em side padding, without a border.

Spacing follows a 4px rhythm (4, 8, 12, 16, 20, 24, 32). Status icons supplement
visible state words; treat them as decorative when adjacent text conveys the
meaning.

## Layout and responsive composition

Review layouts at desktop 1366 wide (at least 768 high), phone 390 × 844, tablet
1024 × 768 or 800 × 768, and short phone 390 × 480. These are review viewports, not
fixed application dimensions.

- **Navigation:** from 1100px a labelled sidebar on `--surface`, in the page's own theme: the roof
  sign and the alerts bell in its top row, then Today, Tasks, Threads and Automations, then
  Repositories, and at its foot New thread, Settings and Sign out, a row like the others. A row is a 16px Lucide icon and
  its name in `--fg-2`; the open page's is `--fg` at 500 on `--nav-current`. Today's row ends with
  how many questions wait, in ink on an amber pill, left out at none. The sign keeps that count in
  words for assistive technology.
  - **Repositories:** once the operator has added one, a row for each with a folder icon. Its count
    is the questions waiting that name one of its tasks, so it is part of Today's count, and a
    question about no task counts for none; at none the count is left out. A row keeps
    Today or Tasks, whichever is open, to that repository, and from any other page opens Today.
    The choice is in the address (`?repository=owner/repo`), so a reload, a link and Back keep it.
    "Show all" beside the heading, "Show all repositories" under the page's heading, and
    the Today and Tasks rows go back to every one. The list scrolls when it doesn't fit; the foot
    stays.

  Below 1100px the navigation is one compact header across the top, on the lacquer: the sign and
  its written count, the alerts bell, then a Menu button (44px) whose menu holds the same rows,
  Repositories included, and Sign out.
  Escape, a click outside or choosing a destination closes it. That header is pinned to
  the top edge of every page, and in-page links and focused fields scroll clear of it.

  Below 720px a tab bar runs along the window's bottom too, on the same ink: Today, Tasks,
  Threads and Settings, each a 22px Lucide icon over its name at 12px, 56px high plus the
  bottom safe area. A tab is `--fg-2`; the open page's is `--fg` at 600 with
  `aria-current`, and so is Threads while a thread is open beside its list.
  Today's icon carries the waiting count in ink on an amber pill, left out at none. An open
  question or task, or a thread shown without its list (through 676px), hides the tabs, so its
  answers or reply have the bottom of the window. The header's Menu still holds every
  destination, and alone holds Automations, New thread, Repositories and Sign out.

  In the Mac app's window the same navigation runs under the window's buttons, which sit in its top
  row from 19px to 79px: in the sidebar the sign, 62px wide, goes to that row's right end, and the
  header starts at 92px. It has no alerts bell and no Sign out, which is in the app's menu. That row, a
  page's heading and the bare ground round the sheet move the window.
- **Alerts bell:** an icon button named "Alerts" that turns this browser's alerts on and
  off: `Bell` and pressed while they are on, `BellOff` otherwise, its tooltip saying which
  ("Alerts on", "Alerts off", "Alerts stopped for this browser", "Couldn't check alerts"). A failure, alerts found
  stopped, or a press while alerts couldn't be checked opens a small popover bubble under
  it with the reason; the next press, its Close icon button or Escape closes it. Where
  alerts can't be turned on here (an unsupported browser, or cab without a contact
  address while they are off) there is no bell, and Settings → Notifications explains.
  Settings shows its own text controls and no bell: one alerts control per page.
- **Shell:** the sidebar (at most 220px), then the page on the sheet (`--bg`): from
  1100px 12px corners, 8px of `--surface` above, below and to the right, and `--sheet-shadow`; below
  that the full width with 16px top corners under the header. Main content uses 20px padding
  and 12–16px gaps and is at most 1200px wide (`--page-max-width`); the sheet still fills the window. Threads
  runs the thread list and the selected thread as panes edge to edge with a hairline
  divider; through 676px it shows one pane at a time.
- **Breakpoints:** below 1100px the navigation is the compact header and the page takes
  the full width under the pinned header; phone controls are 44px from 676px down. The viewport is
  `viewport-fit=cover`, and the phone header's top, the shell's sides, the page's end and
  the tab bar's bottom honour `env(safe-area-inset-*)`.
- **Settings:** one page, at most 1000px wide, of hairline-separated sections: Check-ins,
  Notifications, Repositories, Connected agents and Sign-ins, after This Mac in the Mac app: its
  shortcut, alerts, opening at login and service address. Each has its heading and description in
  a 240px column on the left and one card of summary rows on the right (Sign-ins has its Sign out
  everywhere button there instead); through 760px they stack, and a row's fields move to a line
  of their own under its name.
  - A row holds what it can edit in place. Check-ins open below their summary (`--raised`
    ground, Cancel and Save), a credential's sources, dates, interruptions, Disconnect and
    Revoke fold open under a chevron, and slots, Merge without asking and delivery save as
    they change, with a refusal under the control's row.
  - A step that needs more context opens a dialog from its button: Add repository, a
    repository's lead, Connect agent and Issue credential, as Tasks' Start a task does. It is a 540px native `<dialog>` on
    `--overlay` with a header (title and Close) and a footer (Cancel, then the primary action;
    a destructive one apart on the left). Through 760px it is a sheet from the bottom edge
    over the scrim, scrolling itself. Its title takes focus as it opens; closing returns focus
    to what opened it, or to the row or section heading when that is gone.
  - What a step made, such as a token shown once or what connecting did, takes the form's
    place in the same dialog. While a request runs or a token shows, Escape and Close don't
    close it; Done forgets the token.
  - Revoke, Disconnect, Sign out everywhere and connecting on cab's machine confirm first, with
    the safe choice focused.
- **Changes pane:** from 1024px the Overview's Changes actions open a split in place of
  the inspector: the conversation (at least 480px) and the Changes view (at least
  320px, one surface card like the inspector, sticky under the page top) share the row,
  and the page's 1100px maximum width is lifted while it is open. The card has one
  heading row, "Changes" with Open full width and Close, and its comparison controls,
  status line, changed files and diff are hairline-separated sections inside it, not
  nested cards; the content's own headings are not repeated. The handle between
  them is a 1px `--line` hairline with a 16px hit target (`--line-strong` on hover and
  drag, a 2px `--focus` line on keyboard focus), is a window splitter that Arrow keys,
  Home and End resize, and keeps its width per browser in `localStorage`. Opening
  moves focus into the pane; Close returns it to the opener. It is page state, not a
  route, and below 1024px the same actions select the Changes tab.
- **Changes workbench:** the changed files (an `@pierre/trees` file tree with folders,
  change letters and per-file `+N −M` counts) and the open diff share one card,
  separated by a 1px `--line` hairline with an 8px hit target. The tree opens at 260px,
  resizes between 160px and half the card, and collapses by dragging below 160px or
  with the sidebar button at the start of the diff header (`Hide changed files` /
  `Show changed files`); its width and collapsed state are kept per browser in
  `localStorage`. A card narrower than 720px, such as the Changes pane beside the
  conversation, stacks the tree above the diff. Phones show the tree or the diff one at
  a time with 44px tree rows, and the diff is always unified. The diff is one tab stop:
  Up and Down move the selected line, Shift extends the range, Left and Right switch
  side and Escape clears; clicking a line number selects and Shift-click extends.
- **Focus mode:** from 1024px a `Focus mode` control in More task options, and the `\`
  key, hide the inspector and the Changes pane so the conversation takes the whole row.
  The button is a pressed toggle (`aria-pressed`, `--primary` fill when on). The key is
  ignored in editable fields and dialogs and with Ctrl, Alt or Meta held, so layouts
  that type `\` through AltGr use the button; this is the task workspace's only
  keyboard shortcut, beside the sidebar's ⌘K. The choice is remembered per browser in
  `localStorage`. A link or Changes action that needs a hidden panel shows it for that
  visit without changing the choice. Leaving focus mode restores the inspector fold as
  it was and the pane with its selection. Below 1024px nothing changes.
- **Inbox keys:** from 761px, J and K select the next and previous request in the
  queue's displayed order, like the Next request and Previous request buttons
  (`aria-keyshortcuts`, titles "Next request (J)" and "Previous request (K)"); the queue
  caption says "J and K move between requests". They follow the focus-mode key's rules,
  and are also ignored in menus. After a key move the
  request heading takes focus with a visible `--focus` ring and its row scrolls into
  view. A click keeps focus where it was, except that a request with an unfinished
  answer returns focus to the field last used in it. Phones have no keys.
- **Today keys:** in Today and on the thread page, an open decision's toolbar sits above
  the question: the frame, then "Open in ‹source›" when the source opens on this device,
  "Open in thread" in Today, Snooze (or End snooze) and Dismiss, as icon buttons (28px)
  that grow to 36px with their names beside them from 1100px (`aria-label` always). On a
  phone in Today they move into the ink header instead: Back (to the list) on the left,
  Snooze and a "⋯" More menu (Dismiss, Open in ‹source›, Open in thread) on the right.
  Menus are `role="menu"` popovers with `menuitem`s, arrow keys and Escape (focus returns
  to their button), closed by a click outside; on a phone they are sheets from the bottom
  over a scrim.
  A lone single-choice question is answered by tapping an option: each option is a button,
  the recommended one marked "Recommended", and a tap starts the action at once. A lone
  free-text question, or a lone single-choice question that takes custom text, has a message
  bar at the question's end: one growing field ("Write your answer", or "Your own words"
  labelled for the custom text) with a round arrow icon button named "Send", kept at the bottom of what
  scrolls and, on a phone in Today, fixed above the keyboard and home indicator. On desktop
  Enter in the bar sends and Shift+Enter starts a line; Enter in an empty bar does nothing;
  Escape leaves the bar for the card.
  Words shorter or longer than the question allows are refused at once and stay to fix. An
  optional question may be answered blank: the Send button works with an empty bar, and a lone optional
  single choice without one has an "Answer without choosing" button in the bottom bar.
  Several questions, or a multiple choice, keep their radio buttons and checkboxes with one
  Answer button in the same bottom bar; an incomplete answer is refused at once.
  Every answer, dismissal and snooze waits five seconds for Undo before it is sent (see
  Pending actions). Enter on the focused card or the page answers a decision that has exactly
  one recommended option with it; on a decision that needs input it focuses the first option
  or field instead. On a lone single-choice question keys 1 to 9 answer with the matching
  option; each option shows its key as a 24px badge from 761px, hidden from assistive
  technology, and the card's `aria-keyshortcuts` lists "J K", "Enter" and the digits it takes.
  A digit past the last option, or for an option not on screen, does nothing, and neither a
  digit nor Enter replaces words typed in the message bar. End snooze and a Retry after an
  unconfirmed outcome send at once. In Today only, J and K work from page load, with nothing
  focused: they open the next and previous row in the list, in the order shown across
  sections and skipping folded ones, at its own address, and focus its question. Enter and the digits act on the open
  question from anywhere on the page outside a field. J, K and the digits do nothing with
  Ctrl, Alt or Meta held, in a text field (text input, textarea, select, contenteditable) or
  in an open menu, and J and K do nothing in dialogs. Escape closes an open menu first, then
  leaves a text field, then closes the open disclosure holding focus (focus returns to its
  summary), then undoes the latest action. A "?" button beside the Today heading
  lists the keys from 761px; phones have no keys. In the Mac app, in its window's Today and its
  popover, S opens Snooze (or ends one) and D dismisses the open question, where the digits
  would work. In the popover Escape closes an open menu, then the popover, from a text field
  too, and never undoes; Z does.
- **Pending actions:** an answer, dismissal or snooze started anywhere in the app is written
  to the tab's storage, then waits five seconds while the operator carries on. Its question
  leaves Today's list, the waiting count and the sign at once, and the next question opens.
  An Undo bar at the bottom of the window (above the answers or the tab bar on a phone, over the
  list from 720px and beside the sidebar from 1100px) says what is waiting,
  "Answering “Hold off”", "Snoozing until 13:00",
  'Dismissing “Ship 4.2?”', with Undo and a draining line; it follows the operator to other
  pages. Undo or Escape takes back the latest action first and reopens its question with
  focus. Two starts within half a second count as one tap. Leaving doesn't drop an action: a
  page that is hidden or closing (another app, a locked phone, a closed tab) sends every
  waiting action at once with `keepalive`, a reload or reopened tab replays each stored action
  under its own command id, and Sign out sends them and waits for their outcomes first. The
  store is the tab's own, so after a failed send and a closed tab the question comes back
  unanswered, without its typed text. An action the tab can't store isn't taken: its question
  stays, saying so. A send that takes more than 15 seconds counts as unknown. An action whose
  outcome is unknown brings its question back as Not confirmed with its answer kept, for
  Retry (the same command, never recorded twice) or Discard; one whose question Today no
  longer lists keeps them in the Undo bar instead. Sign out refuses while one is waiting,
  saying so. A refusal, or an update to the decision during its window, sends
  nothing and brings the question back with a line saying why. A sent question stays out of
  the list until Today's next read shows where it went, for at most one poll. Next steps keep
  their own Undo on the card.
- **Today:** a list of rows with one open question. Every open question has its own address,
  `/today/‹decision id›`; plain `/today` is the list, and where there is room the first
  question outside a folded section opens beside it and stays open across refreshes while it stays open. An address
  whose question is no longer open opens nothing in its place: it is replaced by `/today`,
  the status line says "That question is no longer in Today.", and no question opens until
  the operator picks one. Alerts and `/threads/‹id›?decision=‹id›` links open the question
  in its thread. Layouts by width:
  - **1100px and wider:** the sidebar, then the list (280–390px), then the question pane,
    each scrolling on its own.
  - **720–1099px:** a compact header with the alerts bell and a Menu that holds the
    navigation and Sign out, then the list (260–320px) and the question pane.
  - **Below 720px and on a phone:** the same header, then the
    list over the tab bar, or one question, never both. An open question's Back, Snooze and "⋯"
    take the header in place of the sign, the bell and Menu, and it has no tab bar. The question starts with a 44px "‹ Today" Back link
    that returns to the list where it was left, and its action row is fixed at the
    viewport's bottom.

  The list has sections in this order, each titled in plain 13/600 `--fg-2` text with a
  regular-weight muted count, and an empty section is left out: At risk (any card at risk, Notices included,
  by deadline), Stopped on you (the agent says it cannot continue), Holding up work (it says what
  waits on the answer), Waiting on you, Not delivered, Notices, Snoozed, Answered, Reading. An item shows
  once, in the first section it fits. There are no thread groups.

  Every section folds to its heading. The heading is a button with
  `aria-expanded` that looks like plain heading text: title, count, then a trailing 16px Lucide
  `ChevronDown` that turns to point right when folded, in `--fg-2`, with the 2px `--focus`
  outline on keyboard focus and at least 44px high with a touch pointer or on a phone. The count
  stays while folded. Answered starts folded and the rest open; the browser remembers each
  choice. J and K, the question plain `/today` opens, and the one that opens when another leaves
  skip folded items. An address to an item in a folded section unfolds it, as does the "N new" button
  for the sections its questions are in. Folding the section around the open item leaves that item open.

  A row is one link: the frame
  (glyph or avatar, asker, state chip and time asked) over the
  title, 15/500, which wraps to two lines before an ellipsis; a Reading row adds a one-line
  excerpt and quieter text. An Answered row is as quiet, with no chip, and adds the answer in 13px
  `--fg-2` after a Lucide `Check` in `--ok`, hidden from assistive technology: "Merge it · 2:02 PM"
  when no reply is owed (cab's own question, or an asker that collects the answer itself), or
  "Merge it · delivered 2:05 PM". A long answer is cut before its time. An answer that has not
  arrived has no tick and says so: "Queued to T3 Code · Merge it" while its reply waits, or
  "Already answered elsewhere: ‹answer›. Yours was not sent." when this tab's own answer was
  refused for it, until a reload. A question linked to a repository task ends with a muted
  "About: ‹task title›", or "About a task in ‹repository›" when the title is not available; the open
  question links to the task with the same words. Answered lists the last 24 hours' answers, at most 20, newest
  first. The open row is marked with `aria-current` and a
  `--row-current` ground, with no side stripe; on a phone, where the list stands
  alone, no row is marked.

  Once the operator has added a repository, one Needs you section holds the open questions of the
  first four. Kept to one repository, the list says which under its heading, with "Show all
  repositories" and how many questions that leaves out ("2 questions outside this repository").

  New questions don't move the list while it is open. Opening Today shows every open question;
  after that a question or Notice that arrives, or comes back from a snooze, is held out of the
  list, its count and J and K. Rows already listed may still change section, as when one
  becomes at risk. A button at the end of the count's line, in space the
  line always keeps, says how many wait: a Lucide `ArrowUp` with "1 new", or "3 new, 1 at risk"
  ("1 new, at risk" for one alone), `--bg` text on `--fg` in the buttons' own shape. Pressing it shows
  them all and focuses the first new row. They show at once, with no button, when no open
  question is left in the list, and an address opens the question it names even while held. A
  polite live region says that some are waiting once per batch, as the first one is held; later
  ones only change the button's words. The waiting count and the roof sign count held questions
  too. A question settled elsewhere leaves without moving the open one.

  The roof sign in the navigation and the phone header is a signal: lit (amber) while a
  question waits on the operator, and unlit grey (`#6A6D78`, `cab-sign-unlit.svg`) when none
  does. Going out it fades over 0.9s, with no fade under reduced motion; it lights at once.
  Beside it the count is always written ("2 waiting", `--fg-3`), so the sign is never the only
  cue. The count and Today's list come from one read, made on sign-in, on each change, when
  the tab is shown, and every 5 seconds while Today is open. Only an open Today reads it on a
  timer, but a read after a change, after the change stream reconnects or when the tab is
  shown still renews the sign-in, on any page. Notices, Answered and Reading never count, and a snoozed
  decision counts only while it is at risk and listed under At risk.
  When the count is unknown, before the first read or after a failed one, the sign and count keep their last
  state; before any read the sign is unlit with no count. With nothing waiting, and the count
  known, Today says "Nothing needs you." (22/600, or "Nothing needs you until ‹next
  check-in›.") and "The light comes on when an agent asks.", with no picture; after a failed
  refresh it says neither.

  When the open question leaves (answered, snoozed, dismissed, or settled elsewhere) the next
  item of the same kind outside a folded section opens in its place, else the previous, and its address replaces the
  old one (on plain `/today` it opens without an address). A status line, announced but not shown so the list never shifts, says what happened: 'That decision is no longer
  open. Moved to the next decision.' or '… No decisions left.', or '… The other
  decisions are in folded sections.', or only where focus went when
  the operator's own action took it (the Undo bar says what). Focus follows to the new question when it
  was in the pane, and otherwise stays where it was. Every open card and every Reading item
  stays mounted while hidden, so a draft, an Undo window or a Retry, including a Next step's,
  is kept when another row is opened.

  The question pane is at most 640px wide, with no card border; its title is 28/600, and
  25/600 below 720px. A decision on its thread page uses the same question view, as a lifted card under the page's Decisions heading with a 20/600 title, so a decision looks the same in
  both places; its keys work while it has focus. There a settled
  decision is one line, 'You chose “Retry same key”, 12 Dec' (or its status, such as
  "Dismissed", and the day), that opens to show its options, evidence and recorded answer; a
  link to a settled decision opens it. Every question has these parts in every state:
  - **Frame (cab's):** one 20px row in the toolbar with the asker's 20px glyph or avatar (see
    Tokens, from the credential name), the credential name as plain text, the time asked (or
    "Updated" and the time of its latest update) as a short date (12 `--fg-3`, tabular
    figures), and one state chip at the row's end. At risk and Not confirmed leave the frame and are a
    line of their own under the title instead (15px, `--attn` on `--attn-soft`, 10px radius); no other state gets a box.
  - **Earlier line (cab's):** under the title, 12px metadata linking to the last answer given in
    the card's thread before it was asked: 'Earlier: you chose “Retry same key”, 12 Dec', in
    `--fg-3` so it stays quieter than the question. The answer is cut at 60 characters. On touch
    it is 44px high. A card with no such answer, and a Notice, has no line. It is the only
    history on the card; the rest is in the thread.
  - **Body (the agent's):** the title as the question's heading, 20/600; what the agent says the
    question blocks, when it says so, as its own words in 13px body text under a 600-weight
    label, "Stopped" with its sentence and "Holds up" with one line per item, with no state
    colour or icon since cab cannot check the claim; one context line, 13 `--fg-2`; one main
    element; then the rest of the evidence behind a disclosure ("2 more
    checks"). The main element is a figure with its change, a countdown, one image, or a
    table of at most four rows. Until agents can name one, it is the decision's first four
    `fact` evidence items as a label and value table on `--raised` (10px radius, hairline
    rows). A decision with no facts has no main element. The evidence disclosure leads with a
    Lucide `ChevronRight` that turns down when open. cab draws nothing in the body that the
    agent did not send. Then lineage, as full-width rows with a trailing `ChevronRight` that
    link to the choice it follows and the watch that raised it, and the options: rows on
    `--overlay` with `--lift` (14px radius, 16/600 labels with their consequence under them), the
    recommended one enamelled amber and marked "Recommended", the chosen one ink. A tapped
    option is a button; in a form of several questions or a multiple choice each option is a
    real radio button or checkbox with a drawn 22px marker.
  - **Bottom (cab's):** the message bar, or the Answer button of a form, after a hairline,
    sticky at the bottom of what scrolls. A question answered by a tap alone has none.
    It sits at the bottom of the pane, or of a phone's window, however short the question is. In a
    window at least 600px high the options a tap answers with are fixed there too, two abreast where
    they fit, while the question scrolls; past 60% of the window's height (50% on a phone), or the
    room a short question leaves, they scroll by themselves. On a phone they rise above the
    on-screen keyboard with the message bar, and take half of what it leaves of the window. A
    focused control scrolls clear of them, and focusing one of them leaves the question where it is.
    Snooze opens a menu from the toolbar without moving the other tools. On touch every
    control in Today is at least 44px high.
  - **Unsent answer:** an answer typed or chosen but not sent is kept in the tab
    (`sessionStorage`) until the decision is settled or updated, or an explicit Sign out, so
    following a link from the question loses nothing. Coming back finds it open with its text.
    If the decision was updated meanwhile, the question says so.
  - **Failed refresh:** Today shows "Refresh failed. Showing the last fetched data." with the
    time and Try again above the list until a read succeeds.

  State chips are plain 13/600 text in `--fg-2` with no box, except At risk and Not confirmed,
  which are tinted amber (`--attn` on `--attn-soft`, 5px radius), so the primary answer stays the
  one solid amber. At risk, Not confirmed,
  Reply not delivered and Snoozed each have a Lucide icon beside their words, in the list and
  the question, hidden from assistive technology:

  | State | Chip | Body | Actions |
  | --- | --- | --- | --- |
  | Open | "Due Sat 11:00", or "Next check-in 12:30" without a deadline; none when neither is set | Agent's | Options or message bar; Snooze and Dismiss in the toolbar |
  | At risk | `TriangleAlert` "At risk · 26h left", tinted amber | Agent's | As open |
  | Not confirmed | `CircleAlert` "Not confirmed", tinted amber, while an answer or dismissal's outcome is unknown | Agent's, with the warning and Retry | Retry and Discard |
  | Snoozed | `AlarmClock` "Snoozed · until 13:00"; an at-risk snoozed card shows At risk instead and stays under At risk | Title, context and Open in thread | End snooze; "Snoozed with its thread" instead when its thread's snooze hides it |
  | Reply not delivered | `CircleX` "Reply not delivered" (`--risk` text) | The recorded answer; the failure as the context line, shown whole; Open in ‹source› and Open in thread | Copy reply, Done |
  | Answered | None; its row's answer line shows above the card | The question with its recorded answer, read-only; Open in ‹source› and Open in thread | None |
  | Asks nothing (a Notice) | "Expires 18:00" | Agent's | Dismiss |

  On a narrow frame the asker's name shows whole. Today counts Notices apart from decisions ("2 decisions, 1 Notice"), and a Notice's copy never
  calls it a decision. At risk is attention, not failure: rose is kept for a reply that failed. A source with no
  link on this device has no Open in ‹source›.
- **Tasks:** the repositories' tasks at `/tasks`, and one open beside them at `/tasks/‹task id›`; a
  task's older address, `/today/‹task id›`, goes there. It is laid out as Today is at each width,
  with its list on `--surface`. Plain `/tasks` opens no task. Without a repository it says where tasks
  come from and links to Settings. Those under way come first, then stopped, up next, held and
  finished today, with hairlines between rows. A task's row is its title, 14/500, over one progress line of 12px muted text, which
  wraps rather than cut a fact: a bar of four 12px parts (planning, working, reviewing, merging)
  filled in `--run` up to its stage, the stage in 600-weight words, then the repository without its
  owner, how many tasks it waits for, its pull request and the time. Under
  way, an open pull request is its number alone; at any other stage it says "not merged". A stage
  not under way has no bar, and its words are `--fg-2` rather than `--run`. The bar is hidden from assistive technology,
  since the words say the same. The agent's note is only on the task's page. A task with an open question
  carries a 16px amber roof sign and "Needs you", 12/600 `--attn`, over its title, on the board and
  in the list; the sign is hidden from assistive technology and the task's ground never turns amber.

  In a row or card Stop is a `CircleStop` icon button at the end, vertically centred, and Hold is plain
  text; every other button is raised and sits under the row. The task's page keeps Stop in words.
  The open row's and the hovered row's ground takes in its buttons.

  On the heading's own line, at its end, a Layout group of two buttons, List and Board, switches how
  the tasks show; it is a segmented switch. Start a task follows it, then the keys' "?". All are
  icon-only, with a name and tooltip: `List`, `SquareKanban` and `Plus`. With no choice made a window from
  720px opens on the board and a phone on the list, and the browser remembers a choice. The chosen
  repository and the open task stay as they are across a switch. J and K work as in Today.

  The board has five columns: Up next, Building (planning
  and working), In review, Ready (merging) and Finished today. A column heading is 13/600 with a
  muted count, and an empty column says so in 12px muted text ("Nothing up next", "Nothing
  building", "Nothing in review", "Nothing ready", "Nothing finished today"). A stopped task stays
  in the column it stopped in, its progress line reading Stopped; one that never started is in Up
  next. Held tasks sit at the bottom of Up next. Within a column the oldest comes first, and
  Finished today lists the newest first. J and K go down each column in turn. A card is the list's
  row and its buttons on `--overlay` with `--lift` and a 10px radius, its title up to three lines; one that needs the operator has a
  1px `--attn-border` ring, and the open one a 1.5px `--fg` ring. Cards are not dragged, since agents decide when a
  task moves.

  From 720px either layout takes the whole width while no task is open;
  beside the board the open task's pane is 320–420px wide. Columns are at least 200px and scroll
  sideways inside the board, and an opened task's card is scrolled into view. On a phone a column
  is 84% of the width, so the next one shows, and scrolling snaps to columns; the page itself never
  scrolls sideways. A card opens as a row does, and closing its task puts focus back on the card or
  row.

## Shared components

| Component | Use |
| --- | --- |
| Navigation | Every screen: the roof sign with its waiting count, the alerts bell, the destinations, the repositories and Sign out; a compact header with the bell and a Menu below 1100px, and a tab bar below 720px |
| Foundations and controls ([`web/src/ui/`](https://github.com/chrisbanes/cab/tree/archive/legacy-task-service/web/src/ui)) | Buttons, fields, selects, badges, cards, dialogs, sheets and alerts |
| Domain components | Request row, board card, source identity chip, execution blocker, recorded response, structured answers, phone headers, navigation row, column tabs |
| Action feedback | Success line, Details toggle and panel, warning and destructive alerts, Copy button (Copy, Copied, Copy unavailable) |
| Compact progress | Task progress across Inbox, List and Board entry points |
| Review components | Criterion rows, local-feedback context, and the result review panel (decision, recommendation, what changed, criteria, evidence and uncertainty in reading order, then one labelled response fieldset) |
| Inspection components | Observation strip, selectable code line, editor row with separate gutter, marker and source |
| Conversation components | Pinned attention card (phone: one-line banner), agent text with a per-message menu holding Raw text (or Formatted) and Copy (its trigger always visible on an assignment's latest turn and while open, revealed on hover or focus for earlier ones, always visible on touch; Escape closes it and returns focus to the trigger), working status line (polite, throttled, static under reduced motion), tinted operator message, request card, result card (its destination shown only when unresolved), grouped tool row with per-command output, file-change row, delegation sub-conversation (agent, harness and state in its header, the brief's first sentence, and a Full brief toggle for a longer brief), gap marker, composer, Jump to latest |

Rules:

- Content that opens and closes in place (Today's sections, a decision's further evidence, a
  settled decision, an agent's prompt, a credential's details) uses the `.fold` class: its height
  and its chevron take 0.3s to open and 0.25s to close, with Material 3's standard easing,
  `cubic-bezier(0.2, 0, 0, 1)`. Nothing moves as a page loads, nor under reduced motion. Closed content takes no focus and is not read out.
- Project and permitted-assignee fields are selects. Task lists are tables;
  assignments are table rows that disclose their facts. Grouped multi-select
  questions use checkboxes, single-choice questions radios. Labels, descriptions,
  selected values, validation messages and response controls remain explicit.
- Phone screens have the one compact header (the sign, its count and Menu) and the tab bar; a
  detail view has no tab bar and adds a 44px back link with the parent's name, such as "‹ Today", above its
  heading.
- The Reply destination (Comment on item, Message item lead) is a segmented radio
  group named Send to; Send is the only primary button in Reply. An unavailable
  destination stays focusable with `aria-disabled` and its reason. A shared comment has one line above the box, and
  the fuller sending rules sit in a closed "How sending works" disclosure below the
  recipient preview.
- Use a navigation row for anything that only opens another view. Keep buttons for
  actions, with one primary action per view. Desktop buttons hug their label.
- Stop uses the destructive treatment and confirms first; reversible states show
  their counterpart (for example Restore agent).
- Task accountability stays available in Details; the task strip names the lead only
  when different from the project default.

## Operator refinement brief

Make the next decision obvious, and keep its evidence close:

- **Attention:** show the specific decision/intervention, requester when known,
  reason the operator is needed and available response. Keep relevant evidence
  close. Use consistent meaning across the Inbox, List/Board and task detail.
  A result review request opens the one review panel wherever it is reached; label what
  the lead reported apart from what cab recorded.
- **Work views:** distinguish work state, next actor and attention without changing
  the existing board mapping. A running agent alone is insufficient evidence of a
  repair. Show unknown responsibility honestly. Keep readiness, completed work,
  cancellation and provider closure without delivery distinguishable.
- **Task detail:** the Overview is the task's conversation. Pin what is waiting on
  the operator above it, keep outcome and next actor in the header, and put the
  brief, evidence and assignments in the inspector. Default visibility is task
  meaning, state, next actor and decision; Details holds identifiers, revisions,
  provenance and contract caveats. First arrival shows the latest conversation entry
  with Reply docked within its column; phone results and Details follow it. On a
  phone the docked Reply is one textarea (at most 12% of the viewport); it expands
  while the operator engages it (from focus or a press inside it until they move
  outside) or while a send, notice or uncertain state shows. An unsent draft alone
  stays compact. The page's `scroll-padding-bottom` is 62px while the dock is
  compact and 40dvh while it is engaged or expanded, so a focused control clears
  it. From 760px the strip stays on one line with one identity chip; on a phone
  it wraps instead, in strip order, and nothing in it is truncated. Refresh
  source, Focus mode, Improve with lead and Publish share More task options, an
  icon toggle (32px from 1121px, a 44px target below); on a phone they join the
  header's Item actions, so the page has one task menu. Focus mode is
  desktop-only. Delegations read as collapsible sub-conversations in place,
  retaining the task's accountable lead and assignment/conversation identities.
  Use recorded facts and attributed excerpts; add no invented summary
  capability.
- **Composer:** keep project, title and outcome prominent; disclose optional
  context, references, assignee and dependencies with a summary of supplied values.
  Preserve validation, drafts and truthful creation/admission feedback.
- **Readability:** give task meaning and the immediate next step more space than
  repeated navigation metadata. Keep titles distinguishable and supporting text
  readable. Retain semantic state meanings and readable typography.

The UI preserves exact approval material, source ownership, Stop/Resume
limits and command-outcome semantics. It adds no agent/provider selection,
attachments, terminal, browser, runtime or remote-write capabilities. This is a
presentation brief, not a delivery plan.

## Interaction guidance

Apply the exact state and permission rules from SPEC.md. These are presentation
details:

- Retain filters, selected request, scroll anchor, expanded groups and unfinished
  input while updates arrive. Follow new messages only when already at the bottom;
  otherwise provide New updates / Jump to latest.
- After a confirmed Inbox answer or decision, keep a confirmation visible instead
  of automatically selecting the next request. Failed submissions retain input. Once
  a fresh complete read shows the request has left the queue, the pane offers an
  explicit Next request control naming the request after its former place (or the
  one before it when it was last) with its project and task. When nothing is left it
  says "No actionable requests remain" ("No more requests in this view" in the history
  views) with See items in progress, or, under filters with
  other requests loaded, "No more requests match these filters" with Clear filters.
  Previous/Next and J/K continue from the request's former place the same way.
- Recommended/preselected question options are not submitted answers. Show pending,
  recorded, failed, stale, cancelled, already answered, offline and unsupported
  interactions distinctly. Unsupported requests remain unresolved without a blind
  retry or conversion to ordinary chat.
- Every question action reads Answer question, in the Inbox, List/Board and
  task detail; the question text carries the specifics.
- Distinguish Message lead, response to a specific question and approval of an exact
  action. Show destinations and persistence outcomes.
- Preserve source snapshots on failed refresh, showing last successful sync.
- Present Ready-but-blocked work honestly. No automatic GitHub writes are depicted.
- Keep visible keyboard focus, selection constraints and errors beside the affected
  question. Radio groups move with the arrow keys, Space selects, and a failed
  submission focuses the first invalid field.

### Entry points and return behaviour

- The Inbox's In progress and Closed tabs and the project List and Board share the
  compact facts and task detail. The Inbox's Needs you, In progress and Closed, and
  Snoozed beside them, are tabs with a roving tab stop: arrow keys, Home and End move between them, and focus stays on
  the chosen tab when its panel replaces the previous one. Back restores filters, selection and position; Board also restores its
  column.
- A Needs you row names a priority other than normal in `--fg-2`, high and urgent in
  medium-weight `--attn`. The request pane's Priority select with Set priority, and its
  Snooze until time with Snooze, sit under the request's identity line, and the item page's
  Execution panel repeats them for an open item. Controls stay focusable while a command is
  sent (`aria-disabled`). Snoozed rows add when the item returns and End snooze.
- Inbox enters at the relevant request and returns to that queue item, keeping its
  request anchor, queue filters, selected item and position. Task → inspection does
  not answer the request.
- Direct task entry retains project/source context, with the task's project as
  fallback when there is no in-session origin.
- Search is the Threads list's search field. Back through a journey restores the
  previous section and reading anchor.
- Existing pending-request access, exact-material approval, Deny and Leave pending
  flow, Execution, Stop and recovery remain reachable from every task view.
  Independent source and execution holds remain independent of approval, checks
  and merge.
- No context-menu, extension or deep-link surface is designed. The one notification
  surface is the opt-in browser notification controlled from the alerts bell and in
  Settings → Notifications;
  it opens the Inbox and never changes a task. Native Codex/ChatGPT work is
  outside this design.
