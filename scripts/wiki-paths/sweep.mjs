// biome-ignore-all lint/complexity/noCommaOperator: each layout builder makes its files, then gives the wiki path.
// Layout sweep for cab-1925 at 6b46dd3d: runs each layout through the built
// wikiOverlaps()/wikiState() in the runner's order and compares with an oracle
// that does not use dev:ino (it materialises the wiki path and probes with files).
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const [, , modulePath, tmpRoot] = process.argv;
const { wikiOverlaps, wikiState, prospect, holds } = await import(modulePath);

const alias = (p) => `/System/Volumes/Data${p}`;
const aliasWorks = (() => {
  try {
    const real = realpathSync(tmpRoot);
    const [a, b] = [statSync(real), statSync(alias(real))];
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
})();

/** Walks `path` as the kernel would, creating what is missing (dangling targets too). */
function materialise(path, create) {
  let stack = path.split("/").filter(Boolean);
  let cur = "/";
  let hops = 0;
  let dangling = false;
  let missing = false;
  while (stack.length) {
    const seg = stack.shift();
    if (seg === ".") continue;
    if (seg === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, seg);
    let st;
    try {
      st = lstatSync(next);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      missing = true;
      if (!create) {
        cur = next;
        continue;
      }
      mkdirSync(next);
      cur = next;
      continue;
    }
    if (st.isSymbolicLink()) {
      if (++hops > 40)
        throw Object.assign(new Error("loop"), { code: "ELOOP" });
      if (!existsSync(next)) dangling = true;
      const target = readlinkSync(next);
      stack = [...target.split("/").filter(Boolean), ...stack];
      if (target.startsWith("/")) cur = "/";
      continue;
    }
    if (!st.isDirectory() && stack.length)
      throw Object.assign(new Error("notdir"), { code: "ENOTDIR" });
    cur = next;
  }
  return { dir: cur, dangling, missing };
}

/** Overlap by file probes: a file made in one is seen under the other. No identities. */
function probeOverlap(wikiDir, dir, token) {
  if (!wikiDir.includes(token))
    return wikiDir === "/" || dir.startsWith(`${wikiDir}/`)
      ? "wiki-holds(short)"
      : "unprobed";
  const name = `probe-${Math.random().toString(36).slice(2)}`;
  let hit = false;
  try {
    writeFileSync(join(dir, name), "");
    hit = readdirSync(wikiDir, { recursive: true }).some((f) =>
      f.endsWith(name),
    );
    rmSync(join(dir, name));
    if (hit) return "wiki-holds";
    if (!statSync(wikiDir).isDirectory()) return false;
    writeFileSync(join(wikiDir, name), "");
    hit = readdirSync(dir, { recursive: true }).some((f) => f.endsWith(name));
    rmSync(join(wikiDir, name));
    return hit ? "wiki-inside" : false;
  } catch (e) {
    return `probe-error:${e.code}`;
  }
}

const layouts = [];
const add = (group, name, expect, build, opts = {}) =>
  layouts.push({ group, name, expect, build, ...opts });

// c: {R, D, WSP, WS, BR, B, SIDE, ELSE}
const mk = (p) => mkdirSync(p, { recursive: true });

// --- G1 existing relations
add("G1 existing", "wiki = workspace", "refuse", (c) => c.WS, { ws: true });
add("G1 existing", "wiki = data dir", "refuse", (c) => c.D);
add("G1 existing", "wiki = workspaces dir", "refuse", (c) => c.WSP, {
  ws: true,
});
add("G1 existing", "wiki = root of all", "refuse", (c) => c.R);
add(
  "G1 existing",
  "wiki inside workspace",
  "refuse",
  (c) => (mk(join(c.WS, "notes")), join(c.WS, "notes")),
  { ws: true },
);
add("G1 existing", "wiki = base", "refuse", (c) => c.B, { base: true });
add("G1 existing", "wiki = base root", "refuse", (c) => c.BR);
add(
  "G1 existing",
  "wiki inside base",
  "refuse",
  (c) => (mk(join(c.B, "sub")), join(c.B, "sub")),
  { base: true },
);
add(
  "G1 existing",
  "wiki beside (side/wiki)",
  "available",
  (c) => (mk(join(c.SIDE, "wiki")), join(c.SIDE, "wiki")),
);
add(
  "G1 existing",
  "wiki in data dir beside workspaces",
  "unavailable",
  (c) => (mk(join(c.D, "wiki")), join(c.D, "wiki")),
);
add(
  "G1 existing",
  "wiki = another task's workspace",
  "unavailable",
  (c) => (mk(join(c.WSP, "t2")), join(c.WSP, "t2")),
);
add(
  "G1 existing",
  "wiki = sibling with workspace name as prefix",
  "unavailable",
  (c) => (mk(`${c.WS}x`), `${c.WS}x`),
);
add(
  "G1 existing",
  "wiki is a file beside",
  "unavailable",
  (c) => (writeFileSync(join(c.SIDE, "f"), ""), join(c.SIDE, "f")),
);
add(
  "G1 existing",
  "wiki is a file in workspace",
  "refuse",
  (c) => (writeFileSync(join(c.WS, "f"), ""), join(c.WS, "f")),
  { ws: true },
);

// --- G2 missing relations
add(
  "G2 missing",
  "wiki = workspace, not yet made",
  "refuse@pre-ws",
  (c) => c.WS,
);
add("G2 missing", "wiki = ws/notes/wiki, ws not made", "refuse@pre-ws", (c) =>
  join(c.WS, "notes", "wiki"),
);
add(
  "G2 missing",
  "wiki = ws/notes, ws exists",
  "refuse@pre-ws",
  (c) => join(c.WS, "notes"),
  { ws: true },
);
add(
  "G2 missing",
  "wiki = workspaces dir, not made",
  "refuse@pre-ws",
  (c) => c.WSP,
);
add("G2 missing", "wiki = base, not made", "refuse@pre-base", (c) => c.B);
add("G2 missing", "wiki = base/x/y, base not made", "refuse@pre-base", (c) =>
  join(c.B, "x", "y"),
);
add(
  "G2 missing",
  "wiki = base/x, base exists",
  "refuse@pre-base",
  (c) => join(c.B, "x"),
  { base: true },
);
add(
  "G2 missing",
  "wiki = base root, not made",
  "refuse@pre-base",
  (c) => c.BR,
  { noBaseRoot: true },
);
add(
  "G2 missing",
  "wiki = base root/other, base root not made",
  "unavailable",
  (c) => join(c.BR, "other"),
  { noBaseRoot: true },
);
add("G2 missing", "wiki = side/nope", "unavailable", (c) =>
  join(c.SIDE, "nope"),
);
add("G2 missing", "wiki = sibling workspace t2", "unavailable", (c) =>
  join(c.WSP, "t2"),
);
add(
  "G2 missing",
  "wiki = workspace name + x",
  "unavailable",
  (c) => `${c.WS}x`,
);
add("G2 missing", "wiki = data/a/b", "unavailable", (c) => join(c.D, "a", "b"));
add(
  "G2 missing",
  "wiki = data dir, data dir missing",
  "refuse@pre-ws",
  (c) => c.D,
  { noData: true },
);
add(
  "G2 missing",
  "wiki = data/workspaces/t1/deep, data dir missing",
  "refuse@pre-ws",
  (c) => join(c.WS, "deep"),
  { noData: true },
);
add(
  "G2 missing",
  "wiki = data-sibling, data dir missing",
  "unavailable",
  (c) => `${c.D}2`,
  { noData: true },
);

// --- G3 dangling links
const targets = {
  "ws/notes": (c) => join(c.WS, "notes"),
  ws: (c) => c.WS,
  "base/notes": (c) => join(c.B, "notes"),
  base: (c) => c.B,
  elsewhere: (c) => join(c.ELSE, "nowhere"),
};
const forms = {
  "final plain": (l) => l,
  "final trailing /": (l) => `${l}/`,
  "final doubled //": (l) => `${l}//`,
  "doubled before link": (l) => `${dirname(l)}//l`,
  intermediate: (l) => `${l}/wiki`,
  "intermediate doubled": (l) => `${l}//wiki`,
  "intermediate trailing": (l) => `${l}/wiki/`,
  "intermediate two deep": (l) => `${l}/a/b`,
};
for (const [tn, target] of Object.entries(targets))
  for (const [fn, form] of Object.entries(forms))
    for (const ws of tn === "ws" ? [false] : [false, true])
      add(
        `G3 dangling → ${tn}`,
        `${fn}${ws ? " (ws exists)" : ""}`,
        "refuse",
        (c) => {
          symlinkSync(target(c), join(c.SIDE, "l"));
          return form(join(c.SIDE, "l"));
        },
        { ws },
      );
add(
  "G3 dangling other",
  "chain l1 → l2 → ws/notes",
  "refuse",
  (c) => {
    symlinkSync(join(c.WS, "notes"), join(c.SIDE, "l2"));
    symlinkSync(join(c.SIDE, "l2"), join(c.SIDE, "l1"));
    return `${join(c.SIDE, "l1")}/`;
  },
  { ws: true },
);
add(
  "G3 dangling other",
  "relative target into ws",
  "refuse",
  (c) => {
    symlinkSync("../data/workspaces/t1/notes", join(c.SIDE, "l"));
    return `${join(c.SIDE, "l")}//`;
  },
  { ws: true },
);
add(
  "G3 dangling other",
  "dangling link inside workspaces dir",
  "refuse",
  (c) => {
    symlinkSync(join(c.ELSE, "nowhere"), join(c.WSP, "l"));
    return join(c.WSP, "l");
  },
  { ws: true },
);
add(
  "G3 dangling other",
  "link to dir, then dangling link below it into ws",
  "refuse",
  (c) => {
    symlinkSync(c.ELSE, join(c.SIDE, "l"));
    symlinkSync(join(c.WS, "notes"), join(c.ELSE, "d"));
    return join(c.SIDE, "l", "d", "wiki");
  },
  { ws: true },
);

// --- G4 links into existing dirs
add(
  "G4 links existing",
  "link → workspace",
  "refuse",
  (c) => (symlinkSync(c.WS, join(c.SIDE, "l")), join(c.SIDE, "l")),
  { ws: true },
);
add(
  "G4 links existing",
  "link → workspace, trailing /",
  "refuse",
  (c) => (symlinkSync(c.WS, join(c.SIDE, "l")), `${join(c.SIDE, "l")}/`),
  { ws: true },
);
add(
  "G4 links existing",
  "link → ws/sub",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    symlinkSync(join(c.WS, "sub"), join(c.SIDE, "l")),
    join(c.SIDE, "l")
  ),
  { ws: true },
);
add(
  "G4 links existing",
  "link → data dir",
  "refuse",
  (c) => (symlinkSync(c.D, join(c.SIDE, "l")), join(c.SIDE, "l")),
);
add(
  "G4 links existing",
  "link → base",
  "refuse",
  (c) => (symlinkSync(c.B, join(c.SIDE, "l")), join(c.SIDE, "l")),
  { base: true },
);
add(
  "G4 links existing",
  "link → base root",
  "refuse",
  (c) => (symlinkSync(c.BR, join(c.SIDE, "l")), join(c.SIDE, "l")),
);
add(
  "G4 links existing",
  "link → elsewhere (exists)",
  "available",
  (c) => (symlinkSync(c.ELSE, join(c.SIDE, "l")), join(c.SIDE, "l")),
);
add(
  "G4 links existing",
  "link → elsewhere, missing below",
  "unavailable",
  (c) => (symlinkSync(c.ELSE, join(c.SIDE, "l")), join(c.SIDE, "l", "sub")),
);
add(
  "G4 links existing",
  "link → workspace, missing below",
  "refuse",
  (c) => (
    symlinkSync(c.WS, join(c.SIDE, "l")), join(c.SIDE, "l", "sub", "wiki")
  ),
  { ws: true },
);
add(
  "G4 links existing",
  "link → base root, missing base below",
  "refuse@pre-base",
  (c) => (
    symlinkSync(c.BR, join(c.SIDE, "l")), join(c.SIDE, "l", "ens-abc", "wiki")
  ),
);
add(
  "G4 links existing",
  "link → data dir, ws below not made",
  "refuse@pre-ws",
  (c) => (
    symlinkSync(c.D, join(c.SIDE, "l")),
    join(c.SIDE, "l", "workspaces", "t1", "w")
  ),
);
add(
  "G4 links existing",
  "data dir itself reached by link; wiki by real path",
  "refuse",
  (c) => c.WS,
  { ws: true, dataLink: true },
);
add(
  "G4 links existing",
  "data dir by link; wiki missing in real ws",
  "refuse",
  (c) => join(c.WS, "n", "w"),
  { ws: true, dataLink: true },
);

// --- G5 .. through a link
add(
  "G5 .. via link",
  "side/link/../x, link → ws/sub, x missing",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    symlinkSync(join(c.WS, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x`
  ),
  { ws: true },
);
add(
  "G5 .. via link",
  "side/link/../x, link → ws/sub, x exists",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    mk(join(c.WS, "x")),
    symlinkSync(join(c.WS, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x`
  ),
  { ws: true },
);
add(
  "G5 .. via link",
  "side/link/.., link → ws/sub (= ws)",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    symlinkSync(join(c.WS, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/..`
  ),
  { ws: true },
);
add(
  "G5 .. via link",
  "side/link/../x, link → else/sub, x exists",
  "available",
  (c) => (
    mk(join(c.ELSE, "sub")),
    mk(join(c.ELSE, "x")),
    symlinkSync(join(c.ELSE, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x`
  ),
);
add(
  "G5 .. via link",
  "side/link/../x, link → else/sub, x missing",
  "unavailable",
  (c) => (
    mk(join(c.ELSE, "sub")),
    symlinkSync(join(c.ELSE, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x`
  ),
);
add(
  "G5 .. via link",
  "side/link/../x, link → else/sub, x missing, lexical side/x exists",
  "unavailable",
  (c) => (
    mk(join(c.ELSE, "sub")),
    mk(join(c.SIDE, "x")),
    symlinkSync(join(c.ELSE, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x`
  ),
);
add(
  "G5 .. via link",
  "side/link/../x, link → else/sub, else/x DANGLING → ws/notes",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    symlinkSync(join(c.WS, "notes"), join(c.ELSE, "x")),
    symlinkSync(join(c.ELSE, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x`
  ),
  { ws: true },
);
add(
  "G5 .. via link",
  "same, ws not yet made",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    symlinkSync(join(c.WS, "notes"), join(c.ELSE, "x")),
    symlinkSync(join(c.ELSE, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x`
  ),
);
add(
  "G5 .. via link",
  "side/link/../x, else/x DANGLING → ws (not made)",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    symlinkSync(c.WS, join(c.ELSE, "x")),
    symlinkSync(join(c.ELSE, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x`
  ),
);
add(
  "G5 .. via link",
  "side/link/../x, else/x DANGLING → base/notes",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    symlinkSync(join(c.B, "notes"), join(c.ELSE, "x")),
    symlinkSync(join(c.ELSE, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x`
  ),
);
add(
  "G5 .. via link",
  "side/link/../x, else/x DANGLING → base (not made)",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    symlinkSync(c.B, join(c.ELSE, "x")),
    symlinkSync(join(c.ELSE, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x`
  ),
);
add(
  "G5 .. via link",
  "side/link/../x, else/x DANGLING → elsewhere",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    symlinkSync(join(c.ELSE, "nowhere"), join(c.ELSE, "x")),
    symlinkSync(join(c.ELSE, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x`
  ),
);
add(
  "G5 .. via link",
  "side/link/../x/wiki, else/x DANGLING → ws/notes",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    symlinkSync(join(c.WS, "notes"), join(c.ELSE, "x")),
    symlinkSync(join(c.ELSE, "sub"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x/wiki`
  ),
  { ws: true },
);
add(
  "G5 .. via link",
  "side/link/../x, link itself dangling",
  "refuse",
  (c) => (
    symlinkSync(join(c.ELSE, "gone"), join(c.SIDE, "link")),
    `${join(c.SIDE, "link")}/../x`
  ),
);
add(
  "G5 .. plain",
  "side/a/../wiki, all exist",
  "available",
  (c) => (
    mk(join(c.SIDE, "a")),
    mk(join(c.SIDE, "wiki")),
    `${join(c.SIDE, "a")}/../wiki`
  ),
);
add(
  "G5 .. plain",
  "side/missing/../wiki",
  "refuse",
  (c) => (mk(join(c.SIDE, "wiki")), `${join(c.SIDE, "missing")}/../wiki`),
);
add(
  "G5 .. plain",
  "side/nope/..",
  "refuse",
  (c) => `${join(c.SIDE, "nope")}/..`,
);
add(
  "G5 .. plain",
  "side/../data/workspaces/t1 (ws not made)",
  "refuse@pre-ws",
  (c) => `${c.SIDE}/../data/workspaces/t1`,
);

// --- G6 . segments
add(
  "G6 .",
  "side/./wiki exists",
  "available",
  (c) => (mk(join(c.SIDE, "wiki")), `${c.SIDE}/./wiki`),
);
add(
  "G6 .",
  "side/wiki/. exists",
  "available",
  (c) => (mk(join(c.SIDE, "wiki")), `${c.SIDE}/wiki/.`),
);
add("G6 .", "ws/./notes missing", "refuse@pre-ws", (c) => `${c.WS}/./notes`, {
  ws: true,
});
add(
  "G6 .",
  "data/./workspaces/./t1 (ws not made)",
  "refuse",
  (c) => `${c.D}/./workspaces/./t1`,
);
add("G6 .", "side/nope/.", "refuse", (c) => `${c.SIDE}/nope/.`);
add(
  "G6 .",
  "dangling link then /.",
  "refuse",
  (c) => (
    symlinkSync(join(c.WS, "notes"), join(c.SIDE, "l")),
    `${join(c.SIDE, "l")}/.`
  ),
  { ws: true },
);
add(
  "G6 .",
  "./ in the middle of missing (side/a/./b)",
  "refuse",
  (c) => `${c.SIDE}/a/./b`,
);

// --- G7 case and normalization
add(
  "G7 case/NF",
  "DATA/WORKSPACES/T1 case variant, ws not made",
  "refuse@pre-ws",
  (c) => join(c.D, "WORKSPACES", "T1"),
);
add(
  "G7 case/NF",
  "Workspaces/T1/Notes, ws exists",
  "refuse",
  (c) => join(c.D, "Workspaces", "T1", "Notes"),
  { ws: true },
);
add(
  "G7 case/NF",
  "workspaces/T1 only t1 uppercased, wsp exists, ws not",
  "refuse@pre-ws",
  (c) => (mk(c.WSP), join(c.WSP, "T1")),
);
add(
  "G7 case/NF",
  "base name upper-cased, base not made",
  "refuse@pre-base",
  (c) => join(c.BR, "ENS-ABC", "w"),
);
add(
  "G7 case/NF",
  "NFD spelling of a missing NFC workspace parent",
  "refuse@pre-ws",
  (c) => join(c.R, "dáta2", "workspaces", "t1", "w"),
  { dataName: "dáta2", noData: true },
);
add(
  "G7 case/NF",
  "NFC spelling of a missing NFD workspace parent",
  "refuse@pre-ws",
  (c) => join(c.R, "dáta2", "workspaces", "t1"),
  { dataName: "dáta2", noData: true },
);
add(
  "G7 case/NF",
  "NFD spelling of existing accented data dir, ws missing",
  "refuse@pre-ws",
  (c) => join(c.R, "dáta2", "workspaces", "t1", "w"),
  { dataName: "dáta2" },
);
add("G7 case/NF", "long-s workſpaces/t1, workspaces not made", "refuse", (c) =>
  join(c.D, "workſpaces", "t1"),
);
add("G7 case/NF", "Kelvin worKspaces/t1, workspaces not made", "refuse", (c) =>
  join(c.D, "worKspaces", "t1"),
);
add("G7 case/NF", "long-s base name enſ-abc, base not made", "refuse", (c) =>
  join(c.BR, "enſ-abc", "w"),
);

// --- G8 data-volume aliases
if (aliasWorks) {
  const A = (p) => alias(realpathSync(p));
  add("G8 alias", "alias of workspace", "refuse", (c) => A(c.WS), { ws: true });
  add("G8 alias", "alias of data dir", "refuse", (c) => A(c.D));
  add("G8 alias", "alias of base", "refuse", (c) => A(c.B), { base: true });
  add("G8 alias", "alias of base root", "refuse", (c) => A(c.BR));
  add(
    "G8 alias",
    "alias ws + missing notes/wiki",
    "refuse",
    (c) => join(A(c.WS), "notes", "wiki"),
    { ws: true },
  );
  add(
    "G8 alias",
    "alias data + workspaces/t1, ws not made",
    "refuse@pre-ws",
    (c) => join(A(c.D), "workspaces", "t1"),
  );
  add(
    "G8 alias",
    "alias data + workspaces/t1/deep, ws not made",
    "refuse@pre-ws",
    (c) => join(A(c.D), "workspaces", "t1", "deep"),
  );
  add("G8 alias", "alias base root + missing base", "refuse@pre-base", (c) =>
    join(A(c.BR), "ens-abc"),
  );
  add(
    "G8 alias",
    "alias base root + missing base/wiki",
    "refuse@pre-base",
    (c) => join(A(c.BR), "ens-abc", "wiki"),
  );
  add(
    "G8 alias",
    "alias of existing side wiki",
    "available",
    (c) => (mk(join(c.SIDE, "wiki")), A(join(c.SIDE, "wiki"))),
  );
  add("G8 alias", "alias side + missing", "unavailable", (c) =>
    join(A(c.SIDE), "nope"),
  );
  add(
    "G8 alias",
    "data dir configured by alias, wiki by plain ws path",
    "refuse",
    (c) => join(c.R, "data", "workspaces", "t1"),
    { ws: true, dataAlias: true },
  );
  add(
    "G8 alias",
    "data dir by alias, wiki missing in plain ws",
    "refuse",
    (c) => join(c.R, "data", "workspaces", "t1", "n"),
    { ws: true, dataAlias: true },
  );
  add(
    "G8 alias",
    "data dir by alias, plain missing ws (not made)",
    "refuse@pre-ws",
    (c) => join(c.R, "data", "workspaces", "t1", "n"),
    { dataAlias: true },
  );
  add(
    "G8 alias",
    "link → alias of workspace",
    "refuse",
    (c) => (symlinkSync(A(c.WS), join(c.SIDE, "l")), join(c.SIDE, "l")),
    { ws: true },
  );
  add(
    "G8 alias",
    "dangling link → alias ws/notes, trailing /",
    "refuse",
    (c) => (
      symlinkSync(join(A(c.WS), "notes"), join(c.SIDE, "l")),
      `${join(c.SIDE, "l")}/`
    ),
    { ws: true },
  );
}

// --- G9 root
add("G9 root", "/", "refuse", () => "/");
add("G9 root", "//", "refuse", () => "//");
add("G9 root", "/.", "refuse", () => "/.");
add("G9 root", "/..", "refuse", () => "/..");
add("G9 root", "/private (holds the temp root)", "refuse", () => "/private", {
  onlyIf: (c) => c.R.startsWith("/private/"),
});

// --- G10 errors
const notRoot = process.getuid() !== 0;
if (notRoot) {
  add(
    "G10 errors",
    "EACCES: side/locked/wiki",
    "refuse",
    (c) => (
      mk(join(c.SIDE, "locked", "wiki")),
      chmodSync(join(c.SIDE, "locked"), 0o000),
      join(c.SIDE, "locked", "wiki")
    ),
    { unlock: (c) => chmodSync(join(c.SIDE, "locked"), 0o700) },
  );
  add(
    "G10 errors",
    "EACCES: side/locked/missing",
    "refuse",
    (c) => (
      mk(join(c.SIDE, "locked")),
      chmodSync(join(c.SIDE, "locked"), 0o000),
      join(c.SIDE, "locked", "missing")
    ),
    { unlock: (c) => chmodSync(join(c.SIDE, "locked"), 0o700) },
  );
  add(
    "G10 errors",
    "unreadable wiki dir (mode 000) beside",
    "unavailable",
    (c) => (
      mk(join(c.SIDE, "wiki")),
      chmodSync(join(c.SIDE, "wiki"), 0o000),
      join(c.SIDE, "wiki")
    ),
    { unlock: (c) => chmodSync(join(c.SIDE, "wiki"), 0o700) },
  );
}
add(
  "G10 errors",
  "ELOOP: self link",
  "refuse",
  (c) => (
    symlinkSync(join(c.SIDE, "loop"), join(c.SIDE, "loop")),
    join(c.SIDE, "loop")
  ),
);
add(
  "G10 errors",
  "ELOOP: self link /wiki",
  "refuse",
  (c) => (
    symlinkSync(join(c.SIDE, "loop"), join(c.SIDE, "loop")),
    join(c.SIDE, "loop", "wiki")
  ),
);
add(
  "G10 errors",
  "ELOOP: a ↔ b, trailing /",
  "refuse",
  (c) => (
    symlinkSync(join(c.SIDE, "b"), join(c.SIDE, "a")),
    symlinkSync(join(c.SIDE, "a"), join(c.SIDE, "b")),
    `${join(c.SIDE, "a")}/`
  ),
);
add(
  "G10 errors",
  "ENOTDIR: side/file/wiki",
  "refuse",
  (c) => (
    writeFileSync(join(c.SIDE, "file"), ""), join(c.SIDE, "file", "wiki")
  ),
);
add(
  "G10 errors",
  "ENOTDIR: link → file, /wiki",
  "refuse",
  (c) => (
    writeFileSync(join(c.SIDE, "file"), ""),
    symlinkSync(join(c.SIDE, "file"), join(c.SIDE, "l")),
    join(c.SIDE, "l", "wiki")
  ),
);
add("G10 errors", "ENAMETOOLONG segment", "refuse", (c) =>
  join(c.SIDE, "n".repeat(300)),
);
add("G10 errors", "relative path", "refuse", () => "wiki");
add("G10 errors", "empty string", "refuse", () => "");
add(
  "G10 errors",
  "glob characters in an existing wiki",
  "unavailable",
  (c) => (mk(join(c.SIDE, "wi[k]i")), join(c.SIDE, "wi[k]i")),
);

const rows = [];
let n = 0;
for (const layout of layouts) {
  const R = realpathSync(mkdtempSync(join(tmpRoot, "sw-")));
  const token = R.split("/").at(-1);
  const realD = join(R, layout.dataName ?? "data");
  const c = {
    R,
    D: realD,
    BR: join(R, "b"),
    SIDE: join(R, "side"),
    ELSE: join(R, "else"),
  };
  c.WSP = join(c.D, "workspaces");
  c.WS = join(c.WSP, "t1");
  c.B = join(c.BR, "ens-abc");
  if (layout.onlyIf && !layout.onlyIf(c)) continue;
  n++;
  if (!layout.noData) mk(c.D);
  if (!layout.noBaseRoot) mk(c.BR);
  mk(c.SIDE);
  mk(c.ELSE);
  if (layout.ws) mk(c.WS);
  if (layout.base) mk(c.B);
  // What the runner is configured with (may be a link or an alias of the real data dir).
  let dataDir = c.D;
  if (layout.dataLink) {
    symlinkSync(c.D, join(R, "datalink"));
    dataDir = join(R, "datalink");
  }
  if (layout.dataAlias) dataDir = alias(c.D);
  const ws = join(dataDir, "workspaces", "t1");
  const wiki = layout.build(c);

  let result;
  let threw = "";
  const state0 = (() => {
    try {
      return wikiState(wiki, [dataDir, join(dataDir, "workspaces")]).status;
    } catch (e) {
      threw = `READ THREW ${e.message}`;
      return "threw";
    }
  })();
  try {
    if (wikiOverlaps(wiki, [ws])) result = "refuse@pre-ws";
    else {
      mk(ws);
      if (wikiOverlaps(wiki, [ws, c.B])) result = "refuse@pre-base";
      else {
        mk(c.B);
        if (wikiOverlaps(wiki, [ws, ws, c.B])) result = "refuse@handoff";
        else {
          const state = wikiState(wiki, [dataDir]);
          result = `dispatch:${state.status}`;
          if (state.status === "available")
            result += `:${state.path === realpathSync(wiki) ? "real" : "NOT-REAL"}`;
        }
      }
    }
  } catch (e) {
    result = `THREW ${e.message}`;
  }
  // Oracle, after the decision: finish the runner's directories, then judge.
  let truth = "";
  let danglingAtHandoff = false;
  try {
    mk(ws);
    mk(c.B);
    layout.unlock?.(c);
    if (!wiki.startsWith("/"))
      throw Object.assign(new Error("relative"), { code: "RELATIVE" });
    danglingAtHandoff = materialise(wiki, false).dangling;
    const { dir } = materialise(wiki, true);
    const o = [
      probeOverlap(dir, realpathSync(ws), token),
      probeOverlap(dir, realpathSync(c.B), token),
    ];
    truth = o.some((x) => x && x !== "unprobed" && x !== "probe-error:ENOTDIR")
      ? `overlap(${o.filter(Boolean).join(",")})`
      : o.includes("unprobed")
        ? "unprobed"
        : "disjoint";
  } catch (e) {
    truth = `unresolvable:${e.code}`;
  }
  const dispatched = result.startsWith("dispatch");
  const want = layout.expect;
  const matches =
    want === "refuse"
      ? result.startsWith("refuse")
      : want.startsWith("refuse@")
        ? result === want
        : result.startsWith(`dispatch:${want}`) && !result.includes("NOT-REAL");
  const violation =
    dispatched && truth.startsWith("overlap")
      ? "OVERLAP-DISPATCHED"
      : dispatched && danglingAtHandoff
        ? "DANGLING-DISPATCHED"
        : dispatched && truth.startsWith("unresolvable")
          ? "UNRESOLVABLE-DISPATCHED"
          : "";
  rows.push({
    group: layout.group,
    name: layout.name,
    want,
    result,
    read: state0 + threw,
    truth,
    dangling: danglingAtHandoff,
    ok: matches,
    violation,
    wiki: wiki.replaceAll(R, "<R>"),
  });
  try {
    rmSync(R, { recursive: true, force: true });
  } catch {}
}

const groups = new Map();
for (const r of rows) {
  const g = groups.get(r.group) ?? { n: 0, ok: 0, bad: [] };
  g.n++;
  if (r.ok && !r.violation) g.ok++;
  else g.bad.push(r);
  groups.set(r.group, g);
}
console.log(`layouts=${n} aliasWorks=${aliasWorks} tmpRoot=${tmpRoot}`);
for (const [name, g] of groups) {
  console.log(`${g.ok === g.n ? "ok  " : "FAIL"} ${name}: ${g.ok}/${g.n}`);
  if (g.ok !== g.n) process.exitCode = 1;
  for (const r of g.bad)
    console.log(
      `       - ${r.name}\n         wiki=${r.wiki}\n         want=${r.want} got=${r.result} read=${r.read} truth=${r.truth} dangling=${r.dangling} ${r.violation}`,
    );
}
if (process.env.VERBOSE)
  for (const r of rows)
    console.log(
      `${r.group} | ${r.name} | ${r.result} | read=${r.read} | truth=${r.truth}`,
    );
const throws = rows.filter(
  (r) => r.read.includes("threw") || r.result.startsWith("THREW"),
);
console.log(`reads that threw: ${throws.length}`);

// holds() table on synthetic prospects.
if (prospect && holds) {
  const P = (ids, missing = []) => ({ ids, missing });
  const o = (a, b) => holds(a, b) || holds(b, a);
  const cases = [
    ["both missing, equal", P(["r", "a"], ["x"]), P(["r", "a"], ["x"]), true],
    [
      "both missing, prefix",
      P(["r", "a"], ["x"]),
      P(["r", "a"], ["x", "y"]),
      true,
    ],
    [
      "both missing, prefix reversed",
      P(["r", "a"], ["x", "y", "z"]),
      P(["r", "a"], ["x"]),
      true,
    ],
    [
      "both missing, diverge at first",
      P(["r", "a"], ["x"]),
      P(["r", "a"], ["y"]),
      false,
    ],
    [
      "both missing, diverge at second",
      P(["r", "a"], ["x", "y"]),
      P(["r", "a"], ["x", "z"]),
      false,
    ],
    [
      "both missing, different ancestor",
      P(["r", "a"], ["x"]),
      P(["r", "b"], ["x"]),
      false,
    ],
    [
      "both missing, ancestor at different depth",
      P(["r", "a"], ["b", "x"]),
      P(["r", "a", "b"], ["x"]),
      false,
    ],
    ["p missing below q existing", P(["r", "a"], ["x"]), P(["r", "a"]), true],
    ["p missing below ancestor of q", P(["r"], ["x"]), P(["r", "a"]), false],
    [
      "p missing below descendant of q",
      P(["r", "a", "b"], ["x"]),
      P(["r", "a"]),
      true,
    ],
    [
      "p existing, q missing under sibling",
      P(["r", "a"]),
      P(["r", "b"], ["x"]),
      false,
    ],
    [
      "same id via second real path",
      P(["r", "v", "d", "a"]),
      P(["r", "a", "w"]),
      true,
    ],
    [
      "same ancestor id via second real path, missing",
      P(["r", "v", "d", "a"], ["x", "y"]),
      P(["r", "a"], ["x"]),
      true,
    ],
    ["root holds all", P(["r"]), P(["r", "a"], ["x"]), true],
    ["siblings existing", P(["r", "a"]), P(["r", "b"]), false],
  ];
  let bad = 0;
  for (const [name, a, b, want] of cases)
    if (o(a, b) !== want) {
      bad++;
      process.exitCode = 1;
      console.log(`holds FAIL: ${name}: got ${o(a, b)}`);
    }
  console.log(`holds table: ${cases.length - bad}/${cases.length}`);
}
