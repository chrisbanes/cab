import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

type Rgba = [number, number, number, number];

const css = readFileSync("assistant/web/src/tokens.css", "utf8");
// The global placeholder rule: the token it names, and that it is not faded.
const placeholderRule = /::placeholder\s*\{([^}]*)\}/.exec(
  readFileSync("assistant/web/src/styles.css", "utf8"),
)?.[1];
const placeholder = /\bcolor:\s*var\(--([\w-]+)\)/.exec(
  placeholderRule ?? "",
)?.[1];
const themes = ["light", "dark"] as const;

/** A token's colour in a theme, from `#rgb`, `#rrggbbaa` or `oklch(L C H)`, clipped to sRGB. */
function token(name: string, theme: (typeof themes)[number]): Rgba {
  const value = new RegExp(`^\\s*--${name}:\\s*([^;]+);`, "m").exec(css)?.[1];
  assert.ok(value, `--${name} is defined`);
  const pair =
    /^light-dark\(\s*(#\w+|oklch\([^)]*\)),\s*(#\w+|oklch\([^)]*\))\s*\)$/.exec(
      value,
    );
  const colour = pair ? pair[themes.indexOf(theme) + 1]! : value;
  const hex = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(colour);
  if (hex) {
    const channel = (at: number) =>
      parseInt(hex[1]!.slice(at, at + 2), 16) / 255;
    return [
      channel(0),
      channel(2),
      channel(4),
      hex[2] ? parseInt(hex[2], 16) / 255 : 1,
    ];
  }
  const [l, c, h] = (/^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(colour) ?? [])
    .slice(1)
    .map(Number);
  assert.ok(
    l !== undefined && c !== undefined && h !== undefined,
    `--${name}: ${colour}`,
  );
  const a = c * Math.cos((h * Math.PI) / 180),
    b = c * Math.sin((h * Math.PI) / 180);
  const x = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3,
    y = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3,
    z = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const gamma = (linear: number) => {
    const v = Math.min(1, Math.max(0, linear));
    return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  };
  return [
    gamma(4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z),
    gamma(-1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z),
    gamma(-0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z),
    1,
  ];
}

/** `top` drawn over an opaque `ground`. */
const over = (top: Rgba, ground: Rgba) =>
  [0, 1, 2]
    .map((i) => top[i]! * top[3] + ground[i]! * (1 - top[3]))
    .concat(1) as Rgba;

function contrast(one: Rgba, other: Rgba) {
  const luminance = (colour: Rgba) => {
    const [r, g, b] = colour.map((v) =>
      v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4,
    );
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [dark, light] = [luminance(one), luminance(other)].sort(
    (a, b) => a - b,
  );
  return (light! + 0.05) / (dark! + 0.05);
}

const grounds = ["bg", "surface", "sunken", "raised", "overlay"];

for (const theme of themes)
  test(`in the ${theme} theme text reaches 4.5:1, and control outlines and agent glyphs 3:1, on every ground`, () => {
    const reaches = (name: string, on: string, ground: Rgba, least: number) => {
      const ratio = contrast(over(token(name, theme), ground), ground);
      assert.ok(
        ratio >= least,
        `--${name} on ${on}: ${ratio.toFixed(2)}:1, needs ${least}:1`,
      );
    };
    const glyphs = [...css.matchAll(/^\s*--(glyph-\w+):/gm)].map((m) => m[1]!);
    assert.ok(glyphs.length > 0);
    assert.ok(placeholder);
    assert.match(placeholderRule!, /\bopacity:\s*1\s*;/);
    for (const name of grounds) {
      const ground = token(name, theme);
      for (const text of ["fg", "fg-2", "fg-3", "accent-text", placeholder])
        reaches(text, name, ground, 4.5);
      for (const state of ["attn", "risk", "run", "ok", "idle"]) {
        reaches(state, name, ground, 4.5);
        // A badge's words sit on its own soft fill over the ground.
        reaches(
          state,
          `--${state}-soft over ${name}`,
          over(token(`${state}-soft`, theme), ground),
          4.5,
        );
      }
      for (const outline of [
        "line-strong",
        "focus",
        "accent-fill-border",
        ...glyphs,
      ])
        reaches(outline, name, ground, 3);
    }
    // The sidebar's rows, and Today's open one, under their own text.
    for (const row of ["nav-hover", "nav-current", "row-current"])
      for (const text of ["fg", "fg-2"])
        reaches(text, `--${row}`, token(row, theme), 4.5);
    for (const text of ["fg-3", "attn"])
      reaches(text, "--row-current", token("row-current", theme), 4.5);
    reaches("ink", "--accent-fill", token("accent-fill", theme), 4.5);
    // Filled controls: the "N new" button and its hover, amber, and ink.
    reaches("bg", "--fg", token("fg", theme), 4.5);
    reaches("bg", "--fg-2", token("fg-2", theme), 4.5);
    // Buttons and dropdowns have no outline: their words or glyph, and a dropdown's chevrons, mark them.
    for (const [text, fill] of [
      ["fg", "control"],
      ["fg-2", "control"],
      ["risk", "control"],
      ["fg", "control-hover"],
      ["fg-2", "control-hover"],
    ] as const)
      reaches(text, `--${fill}`, token(fill, theme), 4.5);
    // Enamel runs between these fills.
    for (const fill of [
      "accent-fill-top",
      "accent-fill",
      "accent-fill-hover",
    ]) {
      reaches("primary-foreground", fill, token(fill, theme), 4.5);
      reaches("accent-fill-muted-text", fill, token(fill, theme), 4.5);
    }
    reaches("on-ink", "--ink", token("ink", theme), 4.5);
  });

test("on the lacquer, from ink to its sheen, the compact header's and the tab bar's dark text reaches 4.5:1 and its outlines 3:1", () => {
  for (const name of ["ink", "ink-sheen"]) {
    const ground = token(name, "dark");
    for (const [colour, least] of [
      ["fg", 4.5],
      ["fg-2", 4.5],
      ["fg-3", 4.5],
      ["line-strong", 3],
      ["focus", 3],
    ] as const) {
      const ratio = contrast(token(colour, "dark"), ground);
      assert.ok(
        ratio >= least,
        `--${colour} on --${name}: ${ratio.toFixed(2)}:1, needs ${least}:1`,
      );
    }
  }
});
