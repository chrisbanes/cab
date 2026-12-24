import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type InlineSegment,
  parseInline,
  plainText,
} from "../web/src/inline-markdown.js";

/** The segments as compact markup, so each case reads on one line. */
const shown = (parts: readonly InlineSegment[]): string =>
  parts
    .map((part) =>
      part.kind === "text"
        ? part.text
        : `<${part.kind}>${"parts" in part ? shown(part.parts) : part.text}</${part.kind}>`,
    )
    .join("");

const renders = (text: string, expected: string) =>
  assert.equal(shown(parseInline(text)), expected, text);
const asTyped = (...texts: string[]) => {
  for (const text of texts) {
    assert.deepEqual(parseInline(text), [{ kind: "text", text }], text);
    assert.equal(plainText(text), text);
  }
};

test("inline code, bold and emphasis are recognised", () => {
  renders("Run `npm ci` now", "Run <code>npm ci</code> now");
  renders("``a ` b``", "<code>a ` b</code>");
  renders(
    "**bold** and __also__",
    "<strong>bold</strong> and <strong>also</strong>",
  );
  renders("*one* and _two_.", "<em>one</em> and <em>two</em>.");
  renders("(**a b**), *c d*!", "(<strong>a b</strong>), <em>c d</em>!");
});

test("code and emphasis nest inside bold", () => {
  renders("**use `x` now**", "<strong>use <code>x</code> now</strong>");
  renders("**`x`**", "<strong><code>x</code></strong>");
  renders("**so _very_ bad**", "<strong>so <em>very</em> bad</strong>");
});

test("unmatched, spaced and intraword markers show as typed", () => {
  asTyped(
    "a * b",
    "a * b * c",
    "snake_case and SCREAMING_SNAKE_CASE",
    "a*b*c and 2*3*4",
    "** not bold **",
    "*open",
    "close_",
    "a lone ` backtick",
    "**/*.ts and **/*.js",
    "*.test.ts and src/*",
    "```ts",
    "* first\n* second",
  );
});

test("nothing inside a code span is formatted", () => {
  renders("`**a** _b_`", "<code>**a** _b_</code>");
  renders("*a `b* c`", "*a <code>b* c</code>");
});

test("links, images and HTML stay literal text", () => {
  asTyped(
    "[docs](https://example.com/a)",
    "![shot](https://example.com/_a_.png)",
    "<b>bold</b> <img src=x onerror=alert(1)>",
  );
});

test("nothing inside a bare web address is formatted", () => {
  asTyped("see https://example.com/_next_/__a__?q=*b*");
  renders(
    "__see https://example.com/a__",
    "<strong>see https://example.com/a</strong>",
  );
});

test("emphasis stays on one line and newlines are kept", () => {
  asTyped("**two\nlines**", "_a\nb_");
  renders("*a*\n\n`b`\nc", "<em>a</em>\n\n<code>b</code>\nc");
});

test("plain text drops only the recognised markers", () => {
  assert.equal(
    plainText("**Ship `v2`** to *all* of snake_case, a * b\nnow"),
    "Ship v2 to all of snake_case, a * b\nnow",
  );
});
