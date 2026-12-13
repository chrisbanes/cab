// biome-ignore-all lint/complexity/noCommaOperator: each layout builder makes its files, then gives the wiki path.
// Layout sweep for cab-1925 at 6b46dd3d: runs each layout through the built
// wikiOverlaps()/wikiState() in the runner's order and compares with an oracle
// that does not use dev:ino (it materialises the wiki path and probes with files).
import {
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
  if (!wikiDir.includes(token)) {
    if (wikiDir === "/" || dir.startsWith(`${wikiDir}/`))
      return "wiki-holds(short)";
    try {
      const [a, b] = [
        statSync(dir),
        statSync(wikiDir + dir.slice(dir.indexOf("/", 1) === -1 ? 0 : 0)),
      ];
      if (a.dev === b.dev && a.ino === b.ino) return "wiki-holds(other-path)";
    } catch {}
    for (
      let d = dir, rel = "";
      d !== "/";
      rel = `/${d.split("/").at(-1)}${rel}`, d = dirname(d)
    ) {
      // is some ancestor `d` of dir reachable as wikiDir/<name…> with the same identity?
      for (const cand of [
        wikiDir + d,
        `${wikiDir}/Volumes/Data${d}`,
        `${wikiDir}/Data${d}`,
      ]) {
        try {
          const [a, b] = [statSync(d), statSync(cand)];
          if (a.dev === b.dev && a.ino === b.ino && existsSync(cand + rel))
            return "wiki-holds(other-path)";
        } catch {}
      }
    }
    return "unprobed";
  }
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

// ---- extended groups (review of 8a1cdb06)
const L = (c) => join(c.SIDE, "link");
const third = (c) => (mk(join(c.R, "third")), join(c.R, "third"));
const lnk = (target, at) => (symlinkSync(target, at), at);

// --- E1 .. through links in every position
add(
  "E1 .. positions",
  "link→ws/sub, link/../.. (= workspaces)",
  "refuse",
  (c) => (mk(join(c.WS, "sub")), lnk(join(c.WS, "sub"), L(c)), `${L(c)}/../..`),
  { ws: true },
);
add(
  "E1 .. positions",
  "link→ws/sub, link/../../.. (= data)",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")), lnk(join(c.WS, "sub"), L(c)), `${L(c)}/../../..`
  ),
  { ws: true },
);
add(
  "E1 .. positions",
  "link→ws/sub, link/../../../../side/wiki (back out, exists)",
  "available",
  (c) => (
    mk(join(c.WS, "sub")),
    mk(join(c.SIDE, "wiki")),
    lnk(join(c.WS, "sub"), L(c)),
    `${L(c)}/../../../../side/wiki`
  ),
  { ws: true },
);
add(
  "E1 .. positions",
  "link→ws, link/sub2/.. (sub2 exists)",
  "refuse",
  (c) => (mk(join(c.WS, "sub2")), lnk(c.WS, L(c)), `${L(c)}/sub2/..`),
  { ws: true },
);
add(
  "E1 .. positions",
  "link→ws, link/.. (= workspaces)",
  "refuse",
  (c) => (lnk(c.WS, L(c)), `${L(c)}/..`),
  { ws: true },
);
add(
  "E1 .. positions",
  "link→ws, link/../ trailing slash",
  "refuse",
  (c) => (lnk(c.WS, L(c)), `${L(c)}/../`),
  { ws: true },
);
add(
  "E1 .. positions",
  "link→ws, link/../t1 (round trip)",
  "refuse",
  (c) => (lnk(c.WS, L(c)), `${L(c)}/../t1`),
  { ws: true },
);
add(
  "E1 .. positions",
  "link→ws not made, link/../t1",
  "refuse",
  (c) => (lnk(c.WS, L(c)), `${L(c)}/../t1`),
);
add(
  "E1 .. positions",
  "link→workspaces (exists), link/t1, ws not made",
  "refuse@pre-ws",
  (c) => (mk(c.WSP), lnk(c.WSP, L(c)), `${L(c)}/t1`),
);
add(
  "E1 .. positions",
  "link→workspaces, link/../workspaces/t1/n, ws not made",
  "refuse@pre-ws",
  (c) => (mk(c.WSP), lnk(c.WSP, L(c)), `${L(c)}/../workspaces/t1/n`),
);
add(
  "E1 .. positions",
  "link→else/sub, link/../../data/workspaces/t1/notes, ws exists",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    lnk(join(c.ELSE, "sub"), L(c)),
    `${L(c)}/../../data/workspaces/t1/notes`
  ),
  { ws: true },
);
add(
  "E1 .. positions",
  "link→else/sub, link/../../data/workspaces/t1, ws not made",
  "refuse@pre-ws",
  (c) => (
    mk(join(c.ELSE, "sub")),
    lnk(join(c.ELSE, "sub"), L(c)),
    `${L(c)}/../../data/workspaces/t1`
  ),
);
add(
  "E1 .. positions",
  "link→else/sub, link/../../b/ens-abc/w, base not made",
  "refuse@pre-base",
  (c) => (
    mk(join(c.ELSE, "sub")),
    lnk(join(c.ELSE, "sub"), L(c)),
    `${L(c)}/../../b/ens-abc/w`
  ),
);
add(
  "E1 .. positions",
  "two links: side/l1/../l2/../x, l1→else/a, else/l2→ws/sub, x missing",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "a")),
    mk(join(c.WS, "sub")),
    mk(join(c.SIDE, "x")),
    lnk(join(c.ELSE, "a"), join(c.SIDE, "l1")),
    lnk(join(c.WS, "sub"), join(c.ELSE, "l2")),
    `${c.SIDE}/l1/../l2/../x`
  ),
  { ws: true },
);
add(
  "E1 .. positions",
  "two links, x exists in ws",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "a")),
    mk(join(c.WS, "sub")),
    mk(join(c.WS, "x")),
    lnk(join(c.ELSE, "a"), join(c.SIDE, "l1")),
    lnk(join(c.WS, "sub"), join(c.ELSE, "l2")),
    `${c.SIDE}/l1/../l2/../x`
  ),
  { ws: true },
);
add("E1 .. positions", "leading /../ then ws", "refuse", (c) => `/..${c.WS}`, {
  ws: true,
});
add(
  "E1 .. positions",
  "leading /../../ then ws/notes missing, ws not made",
  "refuse@pre-ws",
  (c) => `/../..${c.WS}/notes`,
);
add(
  "E1 .. positions",
  "link→else/sub, link/../y exists (benign, decoy side/y is a file)",
  "available",
  (c) => (
    mk(join(c.ELSE, "sub")),
    mk(join(c.ELSE, "y")),
    writeFileSync(join(c.SIDE, "y"), ""),
    lnk(join(c.ELSE, "sub"), L(c)),
    `${L(c)}/../y`
  ),
);
add(
  "E1 .. positions",
  "link→side2/sub; link/../x where lexical side/x → ws (link, exists) but real x missing",
  "unavailable",
  (c) => (
    mk(join(c.ELSE, "sub")),
    lnk(c.WS, join(c.SIDE, "x")),
    lnk(join(c.ELSE, "sub"), L(c)),
    `${L(c)}/../x`
  ),
  { ws: true },
);

// --- E2 chains of links mixing .. and missing names
add(
  "E2 chains",
  "l1→third/l2→else/sub, l1/../x, else/x missing, decoys side/x third/x",
  "unavailable",
  (c) => (
    mk(join(c.ELSE, "sub")),
    mk(join(c.SIDE, "x")),
    mk(join(third(c), "x")),
    lnk(join(c.ELSE, "sub"), join(c.R, "third", "l2")),
    lnk(join(c.R, "third", "l2"), join(c.SIDE, "l1")),
    `${c.SIDE}/l1/../x`
  ),
);
add(
  "E2 chains",
  "same chain, else/x exists",
  "available",
  (c) => (
    mk(join(c.ELSE, "sub")),
    mk(join(c.ELSE, "x")),
    mk(join(c.SIDE, "x")),
    mk(join(third(c), "x")),
    lnk(join(c.ELSE, "sub"), join(c.R, "third", "l2")),
    lnk(join(c.R, "third", "l2"), join(c.SIDE, "l1")),
    `${c.SIDE}/l1/../x`
  ),
);
add(
  "E2 chains",
  "l1→third/l2→ws/sub, l1/../notes missing, decoys exist",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    mk(join(c.SIDE, "notes")),
    mk(join(third(c), "notes")),
    lnk(join(c.WS, "sub"), join(c.R, "third", "l2")),
    lnk(join(c.R, "third", "l2"), join(c.SIDE, "l1")),
    `${c.SIDE}/l1/../notes`
  ),
  { ws: true },
);
add(
  "E2 chains",
  "l1→third/l2→ws/sub, l1/../notes/a/b missing",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    mk(join(third(c), "notes", "a", "b")),
    lnk(join(c.WS, "sub"), join(c.R, "third", "l2")),
    lnk(join(c.R, "third", "l2"), join(c.SIDE, "l1")),
    `${c.SIDE}/l1/../notes/a/b`
  ),
  { ws: true },
);
add(
  "E2 chains",
  "l1→third/l2→workspaces, l1/t1/n, ws not made",
  "refuse@pre-ws",
  (c) => (
    mk(c.WSP),
    third(c),
    lnk(c.WSP, join(c.R, "third", "l2")),
    lnk(join(c.R, "third", "l2"), join(c.SIDE, "l1")),
    `${c.SIDE}/l1/t1/n`
  ),
);
add(
  "E2 chains",
  "l1→third/l2→workspaces, l1/../workspaces/t1, ws not made",
  "refuse@pre-ws",
  (c) => (
    mk(c.WSP),
    third(c),
    lnk(c.WSP, join(c.R, "third", "l2")),
    lnk(join(c.R, "third", "l2"), join(c.SIDE, "l1")),
    `${c.SIDE}/l1/../workspaces/t1`
  ),
);
add(
  "E2 chains",
  "missing then ..: side/nope/../../data/workspaces/t1",
  "refuse",
  (c) => `${c.SIDE}/nope/../../data/workspaces/t1`,
  { ws: true },
);
add(
  "E2 chains",
  "link→else/sub, link/nope/../../x",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    lnk(join(c.ELSE, "sub"), L(c)),
    `${L(c)}/nope/../../x`
  ),
);
add(
  "E2 chains",
  "link→else/sub, link/../nope/deep",
  "unavailable",
  (c) => (
    mk(join(c.ELSE, "sub")),
    lnk(join(c.ELSE, "sub"), L(c)),
    `${L(c)}/../nope/deep`
  ),
);
add(
  "E2 chains",
  "l1→third/l2 (dangling →ws/notes), l1/../x",
  "refuse",
  (c) => (
    third(c),
    lnk(join(c.WS, "notes"), join(c.R, "third", "l2")),
    lnk(join(c.R, "third", "l2"), join(c.SIDE, "l1")),
    `${c.SIDE}/l1/../x`
  ),
  { ws: true },
);
add(
  "E2 chains",
  "l1→else/sub; else/x→third/l3→ws/notes (dangling chain); l1/../x",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    third(c),
    lnk(join(c.WS, "notes"), join(c.R, "third", "l3")),
    lnk(join(c.R, "third", "l3"), join(c.ELSE, "x")),
    lnk(join(c.ELSE, "sub"), join(c.SIDE, "l1")),
    `${c.SIDE}/l1/../x`
  ),
  { ws: true },
);
add(
  "E2 chains",
  "same, /wiki below, ws not made",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    third(c),
    lnk(join(c.WS, "notes"), join(c.R, "third", "l3")),
    lnk(join(c.R, "third", "l3"), join(c.ELSE, "x")),
    lnk(join(c.ELSE, "sub"), join(c.SIDE, "l1")),
    `${c.SIDE}/l1/../x/wiki`
  ),
);
add(
  "E2 chains",
  "same, x/../y (.. after dangling)",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    third(c),
    lnk(join(c.WS, "notes"), join(c.R, "third", "l3")),
    lnk(join(c.R, "third", "l3"), join(c.ELSE, "x")),
    lnk(join(c.ELSE, "sub"), join(c.SIDE, "l1")),
    `${c.SIDE}/l1/../x/../y`
  ),
  { ws: true },
);
add(
  "E2 chains",
  "dangling link whose target parent is ws via another link: else/x→side/w/notes, side/w→ws",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    lnk(c.WS, join(c.SIDE, "w")),
    lnk(join(c.SIDE, "w", "notes"), join(c.ELSE, "x")),
    lnk(join(c.ELSE, "sub"), L(c)),
    `${L(c)}/../x`
  ),
  { ws: true },
);
add(
  "E2 chains",
  "missing name, then link name that exists lexically: side/nope/link",
  "unavailable",
  (c) => (lnk(c.WS, L(c)), `${c.SIDE}/nope/link`),
  { ws: true },
);

// --- E3 . segments
add(
  "E3 .",
  "link→ws/sub, link/./../x missing",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")), lnk(join(c.WS, "sub"), L(c)), `${L(c)}/./../x`
  ),
  { ws: true },
);
add(
  "E3 .",
  "side/./link/.././x",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    lnk(join(c.WS, "sub"), L(c)),
    `${c.SIDE}/./link/.././x`
  ),
  { ws: true },
);
add(
  "E3 .",
  "link→ws, link/.",
  "refuse",
  (c) => (lnk(c.WS, L(c)), `${L(c)}/.`),
  { ws: true },
);
add(
  "E3 .",
  "link→ws, link/./",
  "refuse",
  (c) => (lnk(c.WS, L(c)), `${L(c)}/./`),
  { ws: true },
);
add("E3 .", "ws/.", "refuse", (c) => `${c.WS}/.`, { ws: true });
add("E3 .", "ws/./. not made", "refuse", (c) => `${c.WS}/./.`);
add(
  "E3 .",
  "/./<side>/wiki exists",
  "available",
  (c) => (mk(join(c.SIDE, "wiki")), `/.${c.SIDE}/wiki`),
);
add(
  "E3 .",
  "link→else/sub, link/./.. (= else)",
  "available",
  (c) => (
    mk(join(c.ELSE, "sub")), lnk(join(c.ELSE, "sub"), L(c)), `${L(c)}/./..`
  ),
);
add(
  "E3 .",
  "dangling→ws/notes then /./x",
  "refuse",
  (c) => (lnk(join(c.WS, "notes"), L(c)), `${L(c)}/./x`),
  { ws: true },
);
add(
  "E3 .",
  "data/./workspaces/./t1/./notes missing, ws made",
  "refuse",
  (c) => `${c.D}/./workspaces/./t1/./notes`,
  { ws: true },
);
add(
  "E3 .",
  "data/workspaces/./t1/notes, ws not made (. among missing)",
  "refuse",
  (c) => `${c.D}/workspaces/./t1/notes`,
);
add(
  "E3 .",
  "data/./workspaces/t1 (. before missing), nothing made",
  "refuse@pre-ws",
  (c) => `${c.D}/./workspaces/t1`,
);

// --- E4 links whose targets contain ..
add(
  "E4 target ..",
  "l→../data/workspaces/t1 (relative), ws exists",
  "refuse",
  (c) => lnk("../data/workspaces/t1", join(c.SIDE, "l")),
  { ws: true },
);
add("E4 target ..", "l→../data/workspaces/t1, ws not made", "refuse", (c) =>
  lnk("../data/workspaces/t1", join(c.SIDE, "l")),
);
add(
  "E4 target ..",
  "l→../data/workspaces (exists), l/t1/n ws not made",
  "refuse@pre-ws",
  (c) => (mk(c.WSP), `${lnk("../data/workspaces", join(c.SIDE, "l"))}/t1/n`),
);
add(
  "E4 target ..",
  "l→<else>/sub/../../data/workspaces/t1 (absolute with ..)",
  "refuse",
  (c) => (
    mk(join(c.ELSE, "sub")),
    lnk(`${c.ELSE}/sub/../../data/workspaces/t1`, join(c.SIDE, "l"))
  ),
  { ws: true },
);
add(
  "E4 target ..",
  "l→<third>/l2/../x, l2→ws/sub, x missing, decoy third/x",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    mk(join(third(c), "x")),
    lnk(join(c.WS, "sub"), join(c.R, "third", "l2")),
    lnk(`${c.R}/third/l2/../x`, join(c.SIDE, "l"))
  ),
  { ws: true },
);
add(
  "E4 target ..",
  "same, x exists in ws",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    mk(join(c.WS, "x")),
    mk(join(third(c), "x")),
    lnk(join(c.WS, "sub"), join(c.R, "third", "l2")),
    lnk(`${c.R}/third/l2/../x`, join(c.SIDE, "l"))
  ),
  { ws: true },
);
add(
  "E4 target ..",
  "same, x exists, path l/deep/missing",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    mk(join(c.WS, "x")),
    mk(join(third(c), "x", "deep", "missing")),
    lnk(join(c.WS, "sub"), join(c.R, "third", "l2")),
    `${lnk(`${c.R}/third/l2/../x`, join(c.SIDE, "l"))}/deep/missing`
  ),
  { ws: true },
);
add(
  "E4 target ..",
  "l→<third>/l2/.., l2→ws/sub (= ws)",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    third(c),
    lnk(join(c.WS, "sub"), join(c.R, "third", "l2")),
    lnk(`${c.R}/third/l2/..`, join(c.SIDE, "l"))
  ),
  { ws: true },
);
add(
  "E4 target ..",
  "l→<third>/l2/.., then l/../t1 (= ws again)",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    third(c),
    lnk(join(c.WS, "sub"), join(c.R, "third", "l2")),
    `${lnk(`${c.R}/third/l2/..`, join(c.SIDE, "l"))}/../t1`
  ),
  { ws: true },
);
add(
  "E4 target ..",
  "l→'.' then l/wiki exists",
  "available",
  (c) => (mk(join(c.SIDE, "wiki")), `${lnk(".", join(c.SIDE, "l"))}/wiki`),
);
add(
  "E4 target ..",
  "l→'..' then l/data/workspaces/t1",
  "refuse",
  (c) => `${lnk("..", join(c.SIDE, "l"))}/data/workspaces/t1`,
  { ws: true },
);
add(
  "E4 target ..",
  "l→'..' then l/data/workspaces/t1/n, ws not made",
  "refuse@pre-ws",
  (c) => `${lnk("..", join(c.SIDE, "l"))}/data/workspaces/t1/n`,
);
add(
  "E4 target ..",
  "l→<ws>/sub/.. , sub exists (= ws)",
  "refuse",
  (c) => (mk(join(c.WS, "sub")), lnk(`${c.WS}/sub/..`, join(c.ELSE, "l"))),
  { ws: true },
);
add(
  "E4 target ..",
  "l→<ws>/sub/.. , sub missing (dangling)",
  "refuse",
  (c) => lnk(`${c.WS}/sub/..`, join(c.ELSE, "l")),
  { ws: true },
);
add(
  "E4 target ..",
  "l→<else>/sub/../y, y exists (benign; decoy)",
  "available",
  (c) => (
    mk(join(c.ELSE, "sub")),
    mk(join(c.ELSE, "y")),
    lnk(`${c.ELSE}/sub/../y`, join(c.SIDE, "l"))
  ),
);
add(
  "E4 target ..",
  "relative chain: side/l→'../third/l2/../x', third/l2→'../data/workspaces/t1/sub'",
  "refuse",
  (c) => (
    mk(join(c.WS, "sub")),
    mk(join(third(c), "x")),
    lnk("../data/workspaces/t1/sub", join(c.R, "third", "l2")),
    lnk("../third/l2/../x", join(c.SIDE, "l"))
  ),
  { ws: true },
);
add(
  "E4 target ..",
  "same link reused twice at different depths: side/l→'..', path side/l/side/l/data/workspaces/t1",
  "refuse",
  (c) => (
    lnk("..", join(c.SIDE, "l")), `${c.SIDE}/l/side/l/data/workspaces/t1`
  ),
  { ws: true },
);
add(
  "E4 target ..",
  "relative link 'up'→'..' placed in two dirs (distinct inodes): else/up, side/up; side/up/else/up/data/workspaces/t1",
  "refuse",
  (c) => (
    lnk("..", join(c.SIDE, "up")),
    lnk("..", join(c.ELSE, "up")),
    `${c.SIDE}/up/else/up/data/workspaces/t1`
  ),
  { ws: true },
);

// --- E5 data-volume aliases with ..
if (aliasWorks) {
  const A = (p) => alias(realpathSync(p));
  add("E5 alias ..", "A(ws)/../t1", "refuse", (c) => `${A(c.WS)}/../t1`, {
    ws: true,
  });
  add(
    "E5 alias ..",
    "A(ws/sub)/..",
    "refuse",
    (c) => (mk(join(c.WS, "sub")), `${A(join(c.WS, "sub"))}/..`),
    { ws: true },
  );
  add(
    "E5 alias ..",
    "A(side)/../data/workspaces/t1, ws exists",
    "refuse",
    (c) => `${A(c.SIDE)}/../data/workspaces/t1`,
    { ws: true },
  );
  add(
    "E5 alias ..",
    "A(side)/../data/workspaces/t1, ws not made",
    "refuse@pre-ws",
    (c) => `${A(c.SIDE)}/../data/workspaces/t1`,
  );
  add(
    "E5 alias ..",
    "A(side)/../data/workspaces/t1/notes missing",
    "refuse",
    (c) => `${A(c.SIDE)}/../data/workspaces/t1/notes`,
    { ws: true },
  );
  add(
    "E5 alias ..",
    "A(br)/../b/ens-abc/w, base not made",
    "refuse@pre-base",
    (c) => `${A(c.BR)}/../b/ens-abc/w`,
  );
  add(
    "E5 alias ..",
    "link→A(else/sub), link/../x missing",
    "unavailable",
    (c) => (
      mk(join(c.ELSE, "sub")), lnk(A(join(c.ELSE, "sub")), L(c)), `${L(c)}/../x`
    ),
  );
  add(
    "E5 alias ..",
    "link→A(else/sub), link/../x exists",
    "available",
    (c) => (
      mk(join(c.ELSE, "sub")),
      mk(join(c.ELSE, "x")),
      lnk(A(join(c.ELSE, "sub")), L(c)),
      `${L(c)}/../x`
    ),
  );
  add(
    "E5 alias ..",
    "link→A(ws/sub), link/../x missing",
    "refuse",
    (c) => (
      mk(join(c.WS, "sub")), lnk(A(join(c.WS, "sub")), L(c)), `${L(c)}/../x`
    ),
    { ws: true },
  );
  add(
    "E5 alias ..",
    "link→A(ws)/sub/.. (target with ..)",
    "refuse",
    (c) => (mk(join(c.WS, "sub")), lnk(`${A(c.WS)}/sub/..`, L(c))),
    { ws: true },
  );
  add(
    "E5 alias ..",
    "data dir by alias, wiki = plain side/../data/workspaces/t1, not made",
    "refuse@pre-ws",
    (c) => `${c.SIDE}/../data/workspaces/t1`,
    { dataAlias: true },
  );
  add(
    "E5 alias ..",
    "A(R)/data/../data/workspaces/t1/n (ws made)",
    "refuse",
    (c) => `${A(c.R)}/data/../data/workspaces/t1/n`,
    { ws: true },
  );
  const up = (c) =>
    A(c.R)
      .split("/")
      .filter(Boolean)
      .slice(3)
      .map(() => "..")
      .join("/");
  add(
    "E6 volume root",
    "/System/Volumes/Data (holds every workspace)",
    "refuse",
    () => "/System/Volumes/Data",
  );
  add(
    "E6 volume root",
    "/System/Volumes/Data/",
    "refuse",
    () => "/System/Volumes/Data/",
  );
  add("E6 volume root", "/System/Volumes", "refuse", () => "/System/Volumes");
  add("E6 volume root", "/System", "refuse", () => "/System");
  add(
    "E6 volume root",
    "A(R)/../… climbed to the Data root",
    "refuse",
    (c) => `${A(c.R)}/${up(c)}`,
  );
  add(
    "E6 volume root",
    "A(ws)/../… climbed to the Data root, ws exists",
    "refuse",
    (c) =>
      `${A(c.WS)}/${A(c.WS)
        .split("/")
        .filter(Boolean)
        .slice(3)
        .map(() => "..")
        .join("/")}`,
    { ws: true },
  );
  add("E6 volume root", "link→/System/Volumes/Data", "refuse", (c) =>
    lnk("/System/Volumes/Data", L(c)),
  );
  add(
    "E6 volume root",
    "/System/Volumes/Data/.. (= /System/Volumes)",
    "refuse",
    () => "/System/Volumes/Data/..",
  );
  add(
    "E6 volume root",
    "control: /System/Volumes/Data/<first dir of R> (below the root)",
    "refuse",
    (c) => `/System/Volumes/Data/${c.R.split("/").filter(Boolean)[0]}`,
  );
}

// --- E7 .. or . after a regular file (the system says ENOTDIR)
add(
  "E7 file/..",
  "side/file/../wiki, wiki exists",
  "refuse",
  (c) => (
    writeFileSync(join(c.SIDE, "file"), ""),
    mk(join(c.SIDE, "wiki")),
    `${c.SIDE}/file/../wiki`
  ),
);
add(
  "E7 file/..",
  "ws/file/.. (= ws lexically)",
  "refuse",
  (c) => (writeFileSync(join(c.WS, "file"), ""), `${c.WS}/file/..`),
  { ws: true },
);
add(
  "E7 file/..",
  "side/file/../../data/workspaces/t1",
  "refuse",
  (c) => (
    writeFileSync(join(c.SIDE, "file"), ""),
    `${c.SIDE}/file/../../data/workspaces/t1`
  ),
  { ws: true },
);
add(
  "E7 file/..",
  "side/file/../nope",
  "refuse",
  (c) => (writeFileSync(join(c.SIDE, "file"), ""), `${c.SIDE}/file/../nope`),
);
add(
  "E7 file/..",
  "side/file/.",
  "refuse",
  (c) => (writeFileSync(join(c.SIDE, "file"), ""), `${c.SIDE}/file/.`),
);
add(
  "E7 file/..",
  "side/file/ (trailing slash on a file)",
  "unavailable",
  (c) => (writeFileSync(join(c.SIDE, "file"), ""), `${c.SIDE}/file/`),
);
add(
  "E7 file/..",
  "link→file, link/../wiki exists",
  "refuse",
  (c) => (
    writeFileSync(join(c.ELSE, "file"), ""),
    mk(join(c.ELSE, "wiki")),
    lnk(join(c.ELSE, "file"), L(c)),
    `${L(c)}/../wiki`
  ),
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
    truth = o.some((x) => x && x !== "unprobed" && !x.startsWith("probe-error"))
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
