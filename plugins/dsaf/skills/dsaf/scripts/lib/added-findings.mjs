/**
 * Which findings does an edit add? The pre-edit gate of dsaf-hook.mjs holds only those against it. The rule: a finding is new when it
 * stands on code that the file did not have, with that finding, in the same form before. So code that the edit leaves as it is passes,
 * wherever it goes, and whoever changes code with a finding fixes it in the same edit. Nothing here guesses whether a changed element
 * is still "the same one".
 *
 * For each rule the forms before the edit are counted, over all files of a patch, and every form past that count is new:
 *   element      its opening tag and its content. A container (a table, a video, a card) is known by its tag alone, so that work on
 *                what it holds is free, unless the tag does not tell which one has the finding: for a rule that reads the
 *                content (NAMED_BY_CONTENT), beside a clean element with the same tag, or when another element has what it held.
 *   declaration  its text, the at-rules around it, one selector of the list and in CSS-in-JS the name of the component. The same for a
 *                selector. Each selector with the defect is one form; the scan names them (BAD_BRANCHES in css-core.mjs).
 *   class string the string, and the name and the keys that it belongs to. Any other script: the statement.
 *   page         for PAGE_WIDE the file.
 * A finding that stands for several defects (`defectCount`) counts as often.
 * finding-identity.mjs says what a finding stands on, and gives one spelling to what a formatter writes in several ways.
 *
 * ponytail: two elements with the same text, one bad and one clean only by what is around them, count as one that moved. Add the
 * parents to the form if that ever hides a defect.
 */
import { BAD_BRANCHES, selectorBranches, splitTopLevelCommas } from "./css-core.mjs";
import { aboutOf, elementsOf, identityKindOf, normalizeUnit, readSource, unitsByText, unitsIn } from "./finding-identity.mjs";

const TIER_RANK = { finish: 1, reflex: 2, floor: 3 };
const MAX_BRANCHES = 1024; // of one selector list
const MAX_JUDGED = 1000; // selectors of lists, before and after the edit; each takes up to a millisecond in a large file
const MAX_CONTENT = 20_000; // of one element
const rules = (ids) => new Set(ids.split(" ").map((id) => `dsaf/a11y-${id}`));
const PAGE_WIDE = rules("html-has-lang html-lang-valid landmark-unique heading-order");
const NAMED_BY_CONTENT = rules("button-name link-name label heading-has-content role-img-name object-alt");
const IS_LINE_RE = /^(?:label|summary|h[1-6]|p|span|.*button)$/i; // never a container

/** One spelling for a piece of a page, without `{" "}`, a space at the end of a line, and `{}`, where a comment stood. */
const flat = (text) => normalizeUnit(text.replace(/\{\s*(?:(["'`])\s*\1\s*)?\}/g, " "));

/** What stands in the element with the tag at `start`. */
function contentAt(src, start) {
  src.contents ??= new Map();
  if (!src.contents.has(start)) {
    const { from, to } = elementsOf(src).get(start);
    src.contents.set(start, flat(src.clean.slice(from, Math.min(to, from + MAX_CONTENT))));
  }
  return src.contents.get(start);
}

/** One spelling for a selector, where white space can be a combinator. */
const spelled = (selector) => selector.replace(/["']/g, "").replace(/:where\(([^(),]*)\)/gi, "$1").replace(/\s+/g, " ").replace(/ ?([>+~,]) ?/g, "$1").replace(/([([]) | (?=[)\]])/g, "$1").trim();
/**
 * A `${...}` in a selector is one word, with what is in it: `[(,` there is no part of the selector. The scan has a class or spaces in
 * its place (selectorHoleWord in dsaf-hook.mjs), so `withoutHoles` is what the scan saw of a mixin or a media query.
 */
const HOLE_RE = /\uf8fe[^\uf8ff]*\uf8ff/g;
const asWord = (hole) => `\uf8fe${normalizeUnit(hole).replace(/[^\w$]/g, (c) => (c < "\x80" ? String.fromCharCode(0xe000 + c.charCodeAt(0)) : c))}\uf8ff`;
const withoutHoles = (selector) => selector.replace(HOLE_RE, " ");
const ROOT = ".dsaf-styled-root"; // what the scan calls the element of a styled template

/** The heads of the blocks around a place, and those of them that are selectors. */
function headsAt(src, at) {
  const around = unitsIn(src.blocks, at, at + 1).map(({ start, open }) => {
    let head = "";
    let from = start;
    for (let i = src.clean.indexOf("${", start); i !== -1 && i < open; i = src.clean.indexOf("${", Math.max(from, i + 1))) {
      const end = src.holes.get(i);
      if (end === undefined || end > open) continue;
      head += src.clean.slice(from, i) + asWord(src.clean.slice(i, end));
      from = end;
    }
    return head + src.clean.slice(from, open);
  });
  return [around, around.filter((head) => !/^\s*@(?!at-root\s+[^\s(]|nest\b)/i.test(head))];
}

/**
 * The selectors of nested rules, written out as in a flat stylesheet, in the order of the scan: for each item of the list `told`, its
 * branches, and `seen`, how many of them the scan has. It does not see a last item that is only filled in.
 */
function listOf(levels, root = "") {
  let all = [{ text: root, isSeen: true }];
  for (const level of levels) {
    const [, at, list] = /^\s*(@at-root|@nest)?([^]*)$/i.exec(level);
    const parts = list.trim() ? splitTopLevelCommas(list) : [""];
    const under = (up, x) => (x.includes("&") ? x.replaceAll("&", up) : at?.toLowerCase() === "@at-root" ? x : `${up} ${x}`);
    all =
      all.length * parts.length > MAX_BRANCHES
        ? all.map(({ text, isSeen }) => ({ text: under(text, list), isSeen }))
        : all.flatMap((up) => parts.map((x, i) => ({ text: under(up.text, x), isSeen: up.isSeen && (parts.length === 1 || i < parts.length - 1 || withoutHoles(x).trim() !== "") })));
  }
  return all.map(({ text, isSeen }) => ({ seen: isSeen ? selectorBranches(withoutHoles(text)).length : 0, told: (text.trim() ? selectorBranches(text) : [""]).map(spelled) }));
}
const flatSelectors = (levels) => listOf(levels).flatMap(({ told }) => told);

/** The selectors that the scan means with the places `bad`, as they are written. */
function selectorsAt(levels, bad) {
  if (!levels.join().match(HOLE_RE)) return bad.map(({ selector }) => spelled(selector));
  const list = listOf(levels, bad.some(({ selector }) => selector.includes(ROOT)) ? ROOT : "");
  const all = list.flatMap(({ told }) => told);
  if (bad.every(({ of }) => of === all.length)) return bad.map(({ at }) => all[at]);
  const size = list.reduce((n, { seen }) => n + seen, 0);
  if (bad.some(({ of }) => of !== size)) return all; // not the list that the scan had
  const places = new Set(bad.map(({ at }) => at));
  let n = 0;
  return list.flatMap(({ seen, told }) => {
    const from = n;
    n += seen;
    if (told.length === seen) return told.filter((_, i) => places.has(from + i));
    return seen === 0 || told.some((_, i) => i < seen && places.has(from + i)) ? told : [];
  });
}

/** The forms of a declaration, a selector or a piece of script: one for each selector that it is for. */
function formsInCode(src, f, { unit, part }) {
  const at = src.lineStarts[f.line - 1] + (f.column ?? 1) - 1;
  const [around, levels] = headsAt(src, at);
  const names = around.filter((head) => !levels.includes(head)).map(normalizeUnit);
  let own = part.kind === "selector" ? "" : unit;
  if (part.kind !== "selector") {
    const text = src.clean.slice(part.start, part.end);
    const string = around.length > 0 ? null : [...text.matchAll(/(["'`])(?:\\[^]|(?!\1)[^\\])*\1/g)].find((m) => at >= part.start + m.index && at < part.start + m.index + m[0].length);
    if (string) own = normalizeUnit(string[0]);
    // The keys of the objects around it, up to the name that is declared.
    for (const { start, end } of unitsIn(src.units, at, at + 1).reverse()) {
      const head = src.clean.slice(start, Math.min(end, start + 300));
      const [, name] = /^(?:(?:export|default|declare|async)\s+)*(?:const|let|var|class|function)\b\s*\*?\s*([\w$]+)/.exec(head) ?? /^([\w$.]+)\s*=(?![=>])/.exec(head) ?? [];
      const [, , quoted, key = quoted] = /^(?:(["'])(.*?)\1|([\w$-]+|\[[^\]]*\]))\s*:(?!:)/.exec(head) ?? [];
      if (name ?? key) (quoted && !/^(?:@|[\w$-]+$)/.test(quoted) ? levels : names).unshift(name ?? key);
      if (name) break;
    }
  }
  // The scan knows which selectors of a list have the defect: the one with a ring is not one of them.
  const bad = src.isJudged ? f[BAD_BRANCHES]?.get() : null;
  return [...new Set(bad ? selectorsAt(levels, bad) : flatSelectors(levels))].map((selector) => [own, selector, ...names].join("\0"));
}

/** What a finding stands on: `forms`, or `tag`, `part`, `name` and `content` of an element, or `isPage`. */
function placeOf(src, f, kind, about) {
  if (kind.kind === "file" || PAGE_WIDE.has(f.ruleId)) return { isPage: true };
  const told = String(f.message ?? "").replace(/\bline \d+/g, "line");
  if (f.ruleId === "dsaf/a11y-no-duplicate-id") return { forms: [told] }; // it can stand on either of the two elements
  if (!about?.part) return { forms: [about?.text ?? `${told}\0${normalizeUnit(f.snippet)}`] };
  return about.part.kind === "tag" ? { tag: about.unit, part: about.part, name: elementsOf(src).get(about.part.start).name, content: contentAt(src, about.part.start) } : { forms: formsInCode(src, f, about) };
}

/** A file and its findings, each with the code that it stands on. */
function readFile({ origin, path = origin, text, findings, isUnread }, isJudged) {
  const src = readSource(String(text ?? "").replace(/\r\n?/g, "\n"), path); // null for a file that was not checked
  src.isJudged = isJudged;
  const found = (findings ?? []).map((f) => {
    const kind = identityKindOf(f.ruleId, true);
    const about = aboutOf(src, f, kind);
    const { start, end } = about?.part ?? { start: src.lineStarts[f.line - 1], end: src.lineStarts[f.line] };
    return { f, unit: about?.part && about.unit, start, code: start === undefined ? "" : src.raw.slice(start, end).replace(/\s+/g, " ").trim(), ...placeOf(src, f, kind, about) };
  });
  return { origin, src, found, isUnread };
}

/**
 * The findings that an edit adds, as a Map: finding -> `{ code, isChange }`: the code that it stands on, and whether a finding of the
 * same rule went away with the edit, so that this can be code that had it and changed. `after` and `before`:
 * `{ origin, path?, text, findings }` for each file, with the file that it was before the edit in `origin`. `isUnread`: nobody
 * knows the findings that a file of `before` had. `isUnknown` of a finding: the code that it stands on can come from such a file.
 */
export function addedFindings(after, before) {
  const added = new Map();
  if (!after.some(({ findings }) => findings?.length > 0)) return added;
  // ponytail: a file with thousands of selectors in lists counts every selector of a list, or the client would not wait for the answer.
  const size = [...before, ...after].flatMap(({ findings }) => findings ?? []).reduce((n, f) => n + (f[BAD_BRANCHES]?.size ?? 0), 0);
  const [was, now] = [before, after].map((files) => files.map((file) => readFile(file, size <= MAX_JUDGED)));

  // The elements with one tag and a finding of one rule, and whether their content counts.
  const groups = new Map();
  const groupOf = ({ f, tag, name }) => {
    const key = `${f.ruleId}\0${tag}`;
    if (!groups.has(key)) groups.set(key, { tag, name, parts: new Set(), was: [], now: [] });
    return groups.get(key);
  };
  for (const [side, files] of Object.entries({ was, now })) {
    for (const x of files.flatMap(({ found }) => found)) {
      if (!x.tag) continue;
      groupOf(x).parts.add(x.part);
      groupOf(x)[side].push(x.content);
    }
  }
  const numberIn = (files, unit) => files.reduce((n, { src }) => n + (unitsByText(src).get(unit)?.length ?? 0), 0);
  /** Is the content of one of them the content of another element with this name in the files? */
  const isElsewhere = (contents, files, own, { name, parts }) => {
    const others = new Set(contents.filter((x) => x && !own.includes(x)));
    return others.size > 0 && files.some(({ src }) => src.units.some((part) => part.kind === "tag" && !parts.has(part) && elementsOf(src).get(part.start).name === name && others.has(contentAt(src, part.start))));
  };
  const isByContent = (group) => (group.isByContent ??= numberIn([...was, ...now], group.tag) > group.parts.size || isElsewhere(group.was, now, group.now, group) || isElsewhere(group.now, was, group.was, group));
  const isContainer = ({ content, name }) => !IS_LINE_RE.test(name) && (content === "" || content.includes("<"));
  // A page that is only in another place now is the page that it was.
  const pageOf = ({ origin, src }) => (was.some((o) => o.origin === origin) ? origin : was.find((o) => o.src.clean.trim() === src.clean.trim() && !now.some((n) => n.origin === o.origin))?.origin ?? origin);
  const formsOf = (file, x) => {
    const isWhole = x.tag && (NAMED_BY_CONTENT.has(x.f.ruleId) || !isContainer(x) || isByContent(groupOf(x)));
    const forms = x.isPage ? [pageOf(file)] : x.forms ?? [isWhole ? `${x.tag}\0${x.content}` : x.tag];
    // One finding for several defects counts as often: `defectCount`.
    return Array.from({ length: Math.min(x.f.defectCount || 1, MAX_JUDGED) }, () => forms.map((form) => `${x.f.ruleId}\0${form}`)).flat();
  };

  const rankOf = (f) => TIER_RANK[f.tier] ?? 3;
  const left = new Map(); // form -> the ranks of the old findings with it
  for (const file of was) {
    for (const x of file.found) {
      for (const form of formsOf(file, x)) {
        if (!left.has(form)) left.set(form, []);
        left.get(form).push(rankOf(x.f));
      }
    }
  }
  /** How often code like this is there for each selector. */
  const selectorsWith = (src, unit) => {
    src.selectors ??= new Map();
    if (!src.selectors.has(unit)) {
      const count = new Map();
      for (const { start } of unitsByText(src).get(unit) ?? []) for (const x of flatSelectors(headsAt(src, start)[1])) count.set(x, (count.get(x) ?? 0) + 1);
      src.selectors.set(unit, count);
    }
    return src.selectors.get(unit);
  };
  /** Is code like this, for one of the same selectors, no longer in a file that was not read? */
  const hasLeft = ({ src }, { unit, start }) =>
    unit !== undefined && was.some((o) => {
      if (!o.isUnread || !unitsByText(o.src).has(unit)) return false;
      const kept = now.filter((n) => n.origin === o.origin);
      return flatSelectors(headsAt(src, start)[1]).some((x) => (selectorsWith(o.src, unit).get(x) ?? 0) > kept.reduce((n, k) => n + (selectorsWith(k.src, unit).get(x) ?? 0), 0));
    });
  for (const file of now) {
    for (const x of file.found) {
      const isOld = formsOf(file, x).map((form) => {
        const ranks = left.get(form) ?? [];
        const i = ranks.findIndex((rank) => rank >= rankOf(x.f)); // a lower tier does not stand for a higher one
        return i !== -1 && ranks.splice(i, 1).length > 0;
      });
      if (!isOld.every(Boolean)) added.set(x.f, { code: x.code, ...(hasLeft(file, x) ? { isUnknown: true } : {}) });
    }
  }
  const gone = new Set([...left].filter(([, ranks]) => ranks.length > 0).map(([form]) => form.split("\0")[0]));
  for (const [f, about] of added) about.isChange = gone.has(f.ruleId);
  return added;
}
