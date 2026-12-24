/**
 * An oracle for branches: a small random template is written out as every page that it can render, and the scan has to agree with
 * the pages about skipped heading levels, equal ids and `<nav>` elements with one name. A part from elsewhere can bring a heading.
 */
const HEAD = (level, n) => ({ kind: "h", level, n });
const LANGS = {
  "a.html": { // Jinja
    wrap: (s) => `<!DOCTYPE html>\n<html lang="en"><head><title>T</title></head><body><main>\n${s}\n</main></body></html>\n`,
    cond: (c) => (c.is ? c.name : `not ${c.name}`),
    part: '{% include "a.html" %}',
    if: (arms) => arms.map(([c, body], i) => `${c ? `{% ${i ? "elif" : "if"} ${c} %}` : "{% else %}"}\n${body}`).join("") + "{% endif %}\n",
    loop: (item, list, body) => `{% for ${item} in ${list} %}\n${body}{% endfor %}\n`,
  },
  "a.component.html": {
    wrap: (s) => `${s}\n`,
    cond: (c) => (c.is ? c.name : `!${c.name}`),
    part: "<app-part></app-part>",
    if: (arms) => arms.map(([c, body], i) => `${i ? "} " : ""}${c ? `@${i ? "else if" : "if"} (${c}) {` : "@else {"}\n${body}`).join("") + "}\n",
    loop: (item, list, body) => `@for (${item} of ${list}; track ${item}) {\n${body}}\n`,
  },
  "a.svelte": {
    wrap: (s) => `<main>\n${s}\n</main>\n`,
    cond: (c) => (c.is ? c.name : `!${c.name}`),
    part: "{@render children()}",
    if: (arms) => arms.map(([c, body], i) => `${c ? `{${i ? ":else if" : "#if"} ${c}}` : "{:else}"}\n${body}`).join("") + "{/if}\n",
    loop: (item, list, body) => `{#each ${list} as ${item}}\n${body}{/each}\n`,
  },
  "a.vue": {
    wrap: (s) => `<template><main>\n${s}\n</main></template>\n`,
    cond: (c) => (c.is ? c.name : `!${c.name}`),
    part: "<slot></slot>",
    if: (arms) => arms.map(([c, body], i) => `<div ${c ? `${i ? "v-else-if" : "v-if"}="${c}"` : "v-else"}>\n${body}</div>\n`).join(""),
    loop: (item, list, body) => `<div v-for="${item} in ${list}">\n${body}</div>\n`,
  },
  "a.tsx": {
    wrap: (s, early) => `export function A({ a, b, l }) {\n${early ? `if (${early[0]}) return <main>\n${early[1]}</main>;\n` : ""}return <main>\n${s}\n</main>;\n}\n`,
    cond: (c) => (c.is ? c.name : `!${c.name}`),
    part: "{children}",
    if: (arms) => {
      const text = ([c, body], rest) => (rest.length ? `${c} ? <div>\n${body}</div> : ${text(rest[0], rest.slice(1))}` : c ? `${c} && <div>\n${body}</div>` : `<div>\n${body}</div>`);
      return `{${arms.length === 1 ? `${arms[0][0]} && <div>\n${arms[0][1]}</div>` : text(arms[0], arms.slice(1)).replace(/ : (\S+) && (<div>[\s\S]*)$/, " : $1 ? $2 : null")}}\n`;
    },
    loop: (item, list, body) => `{${list}.map((${item}) => <div key={${item}}>\n${body}</div>)}\n`,
  },
};
export function oracleCases(count, seed = 7) {
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const out = [];
  for (let k = 0; k < count; k++) {
    const file = Object.keys(LANGS)[k % 5];
    const lang = LANGS[file];
    let n = 0;
    // A template: a list of leaves (heading, element with an id, nav), conditionals and loops.
    const make = (depth, item, asked = []) => Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => {
      const r = rnd();
      if (depth < 2 && r < 0.4) {
        const names = ["a", "b", ...(item ? [`${item}.a`] : [])].filter((x) => !asked.includes(x));
        if (names.length === 0) return HEAD(2, n++);
        const conds = [{ name: pick(names), is: rnd() < 0.6 }];
        const seen = conds[0].name;
        const other = names.filter((x) => x !== seen);
        if (other.length > 0 && rnd() < 0.3) conds.push({ name: pick(other), is: true });
        const inside = [...asked, ...conds.map((c) => c.name)];
        const arms = conds.map((cond) => ({ cond, body: make(depth + 1, item, inside) }));
        if (rnd() < 0.5) arms.push({ cond: null, body: make(depth + 1, item, inside) });
        return { kind: "if", arms };
      }
      if (depth < 2 && r < 0.5 && !item) return { kind: "loop", item: "i", body: make(depth + 1, "i", asked) };
      if (r < 0.57) return { kind: "part", n: n++ };
      if (r < 0.85) return { kind: "h", level: pick([1, 2, 2, 3, 3, 4]), n: n++ };
      return r < 0.93 ? { kind: "id", id: pick(["x", "y"]), n: n++ } : { kind: "nav", n: n++ };
    });
    const first = file === "a.tsx" && rnd() < 0.3 ? { name: "a", is: rnd() < 0.5 } : null;
    const early = first && { cond: first, body: [HEAD(1, n++), ...make(1, null, ["a"])] };
    const tree = [HEAD(1, n++), ...make(0, null, first ? ["a"] : [])];
    const leaf = (x) => (x.kind === "h" ? `<h${x.level}>t${x.n}</h${x.level}>\n` : x.kind === "id" ? `<p id="${x.id}">t${x.n}</p>\n` : x.kind === "part" ? `${lang.part}\n` : `<nav>t${x.n}</nav>\n`);
    const write = (list) => list.map((x) => (x.kind === "if" ? lang.if(x.arms.map((arm) => [arm.cond && lang.cond(arm.cond), write(arm.body)])) : x.kind === "loop" ? lang.loop(x.item, "l", write(x.body)) : leaf(x))).join("");
    const source = lang.wrap(write(tree), early && [lang.cond(early.cond), write(early.body)]);
    // Every page: `a` and `b` have one value in a page, `i.a` one in each of two turns of the loop.
    const pages = [];
    for (let bits = 0; bits < 16; bits++) {
      const [a, b, i1, i2] = [1, 2, 4, 8].map((x) => Boolean(bits & x));
      const render = (list, turn) => list.flatMap((x) => {
        if (x.kind === "loop") return [i1, i2].flatMap((value, t) => render(x.body, { value, t }));
        if (x.kind !== "if") return [x];
        const holds = (c) => ({ a, b, "i.a": turn?.value })[c.name] === c.is;
        return render(x.arms.find((arm) => !arm.cond || holds(arm.cond))?.body || [], turn);
      });
      pages.push(early && ({ a, b })[early.cond.name] === early.cond.is ? render(early.body) : render(tree));
    }
    out.push({ file, source, pages });
  }
  return out;
}
/** What the pages say of the leaf with number `n`: `can` be wrong in one of them, and `must` be reported. `shown`: it is on a page at all. */
export function truthOf({ pages }) {
  const can = { h: new Set(), id: new Set(), nav: new Set() };
  const must = { id: new Set(), nav: new Set() };
  const [shown, fine] = [new Set(), new Set()];
  for (const page of pages) {
    const heads = page.filter((x) => x.kind === "h" || x.kind === "part");
    heads.forEach((x, i) => (i > 0 && x.kind === heads[i - 1].kind && x.level - heads[i - 1].level > 1 ? can.h : fine).add(x.n));
    // Two that are written must be reported. One that a loop repeats is wrong too, but the scan need not say so.
    page.forEach((x, i) => {
      if (x.kind === "h" || x.kind === "part") return;
      if (page.some((y) => y.kind === x.kind && y.id === x.id && y.n < x.n)) must[x.kind].add(x.n);
      if (page.indexOf(x) < i) can[x.kind].add(x.n);
    });
    for (const x of page) shown.add(x.n);
  }
  for (const kind of ["id", "nav"]) for (const n of must[kind]) can[kind].add(n);
  return { can, shown, must: { ...must, h: new Set([...can.h].filter((n) => !fine.has(n))) } };
}
