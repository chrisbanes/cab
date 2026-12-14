// Differential fuzz: the built prospect() and resolveReal() against the system's own
// resolution (statSync / lstatSync), over random trees of dirs, files and links.
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
const [, , modulePath, tmpRoot, treesArg, seedArg] = process.argv;
const { prospect, resolveReal } = await import(modulePath);
let seed = Number(seedArg ?? 1);
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
const pick = (a) => a[Math.floor(rnd() * a.length)];
const id = (p) => {
  const s = statSync(p, { bigint: true });
  return `${s.dev}:${s.ino}`;
};
const absent = (e) => e.code === "ENOENT";
/** prospect() rewritten on the system's resolution only. */
function reference(path) {
  const missing = [];
  let at = `/${path.split("/").filter(Boolean).join("/")}`;
  for (;;) {
    try {
      return { last: id(at), missing };
    } catch (e) {
      if (!absent(e)) throw e;
      let there = true;
      try {
        lstatSync(at);
      } catch (e2) {
        if (!absent(e2)) throw e2;
        there = false;
      }
      if (there)
        throw Object.assign(new Error("dangling"), { code: "DANGLING" });
      const name = basename(at);
      if (name === "." || name === ".." || dirname(at) === at) throw e;
      missing.unshift(name.normalize("NFC").toLowerCase());
      at = dirname(at);
    }
  }
}
const counts = {};
const bump = (k, ex) => {
  counts[k] ??= { n: 0, ex: [] };
  counts[k].n++;
  if (counts[k].ex.length < 4) counts[k].ex.push(ex);
};
for (let t = 0; t < Number(treesArg ?? 100); t++) {
  const R = realpathSync(mkdtempSync(join(tmpRoot, "fz-")));
  const dirs = [R];
  const made = [];
  for (let i = 0; i < 6; i++) {
    const d = join(pick(dirs), pick(["a", "b", "c"]));
    try {
      mkdirSync(d);
      dirs.push(d);
      made.push(`d ${d}`);
    } catch {}
  }
  for (let i = 0; i < 2; i++) {
    const f = join(pick(dirs), "f");
    try {
      writeFileSync(f, "", { flag: "wx" });
      made.push(`f ${f}`);
    } catch {}
  }
  const seg = () =>
    pick([
      "a",
      "b",
      "c",
      "a",
      "b",
      "f",
      "l1",
      "l2",
      "l3",
      "l4",
      "..",
      "..",
      ".",
      "zz",
    ]);
  for (let i = 0; i < 6; i++) {
    const at = join(pick(dirs), pick(["l1", "l2", "l3", "l4"]));
    const n = 1 + Math.floor(rnd() * 4);
    const rel = Array.from({ length: n }, seg).join("/");
    const target = rnd() < 0.5 ? rel : `${pick(dirs)}/${rel}`;
    try {
      symlinkSync(target, at);
      made.push(`l ${at} -> ${target}`);
    } catch {}
  }
  for (let i = 0; i < 400; i++) {
    const n = 1 + Math.floor(rnd() * 6);
    const p = `${pick(dirs)}/${Array.from({ length: n }, seg).join(rnd() < 0.1 ? "//" : "/")}${rnd() < 0.1 ? "/" : ""}`;
    const show = `${p.replaceAll(R, "<R>")}   [${made.map((m) => m.replaceAll(R, "<R>")).join("; ")}]`;
    // 1. resolveReal against the system
    let k, j;
    try {
      k = id(p);
    } catch (e) {
      k = `!${e.code}`;
    }
    try {
      j = id(resolveReal(p));
    } catch (e) {
      j = `!${e.code}`;
    }
    if (k !== j)
      bump(
        k[0] !== "!" && j[0] !== "!"
          ? "REALPATH: both resolve, DIFFERENT directory"
          : j[0] !== "!"
            ? `realpath: resolveReal resolves, system says ${k}`
            : `realpath: system resolves, resolveReal says ${j}`,
        show,
      );
    else bump("realpath: agree", "");
    // 2. prospect against the reference
    let want, got;
    try {
      want = reference(p);
    } catch (e) {
      want = `!${e.code}`;
    }
    try {
      const g = prospect(p);
      got = { last: g.ids.at(-1), missing: g.missing };
    } catch {
      got = "!";
    }
    const w = typeof want === "string",
      g = typeof got === "string";
    if (w && g) bump("prospect: both refuse", "");
    else if (w)
      bump(
        `PROSPECT: answers where the system gives ${want}`,
        `${show} => ${JSON.stringify(got)}`,
      );
    else if (g) bump("prospect: refuses where the system answers", show);
    else if (
      want.last !== got.last ||
      want.missing.join("/") !== got.missing.join("/")
    )
      bump(
        "PROSPECT: DIFFERENT place",
        `${show} want ${JSON.stringify(want)} got ${JSON.stringify(got)}`,
      );
    else
      bump(
        want.missing.length
          ? "prospect: agree (missing names)"
          : "prospect: agree (exists)",
        "",
      );
  }
  rmSync(R, { recursive: true, force: true });
}
for (const [k, v] of Object.entries(counts).sort()) {
  console.log(`${String(v.n).padStart(7)}  ${k}`);
  // A misplaced or wrongly refused path, or resolveReal resolving to another directory, fails the run.
  if (/^(PROSPECT|REALPATH)|refuses where/.test(k)) process.exitCode = 1;
  if (
    k === k.toUpperCase() ||
    /[A-Z]{4}/.test(k) ||
    k.includes("resolveReal resolves") ||
    k.includes("refuses where")
  )
    for (const e of v.ex) console.log(`           e.g. ${e}`);
}
