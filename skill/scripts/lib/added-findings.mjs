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
 * finding-identity.mjs says what a finding stands on, and gives one spelling to what a formatter writes in several ways.
 *
 * ponytail: two elements with the same text, one bad and one clean only by what is around them, count as one that moved. Add the
 * parents to the form if that ever hides a defect.
 */
import { BAD_BRANCHES, selectorBranches } from "./css-core.mjs";
import { VOID_TAG_RE, aboutOf, identityKindOf, normalizeUnit, readSource, unitCounts, unitsIn } from "./finding-identity.mjs";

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

/** The name of the element with this opening tag, and what stands between its tags. */
function elementOf({ clean }, { start, end }) {
  const [, name] = /^<([\w.:-]*)/.exec(clean.slice(start, end));
  if (clean[end - 2] === "/" || (VOID_TAG_RE.test(name) && !/^[A-Z][a-z]/.test(name))) return { name, content: "" }; // `<Link>` is a component
  const text = clean.slice(end, end + MAX_CONTENT);
  let depth = 1;
  for (const m of text.matchAll(new RegExp(`<(/?)${name.replace(/\W/g, "\\$&")}(?![\\w.:-])(?![^<>]*/>)`, "g"))) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return { name, content: flat(text.slice(0, m.index)) };
  }
  return { name, content: flat(text) };
}

/** One spelling for a selector, where white space can be a combinator. */
const spelled = (selector) => selector.replace(/["']/g, "").replace(/:where\(([^(),]*)\)/gi, "$1").replace(/\s+/g, " ").replace(/ ?([>+~,]) ?/g, "$1").replace(/([([]) | (?=[)\]])/g, "$1").trim();
const branchesOf = (list) => selectorBranches(list).map(spelled);
/** The selectors of nested rules, written out as in a flat stylesheet. */
function flatSelectors(levels) {
  let all = [""];
  for (const level of levels) {
    const [, at, list] = /^\s*(@at-root|@nest)?([^]*)$/i.exec(level);
    const parts = branchesOf(list);
    const under = (up, x) => (x.includes("&") ? x.replaceAll("&", up) : at?.toLowerCase() === "@at-root" ? x : spelled(`${up} ${x}`));
    all = all.length * parts.length > MAX_BRANCHES ? all.map((up) => under(up, spelled(list))) : all.flatMap((up) => parts.map((x) => under(up, x)));
  }
  return all;
}

/** The forms of a declaration, a selector or a piece of script: one for each selector that it is for. */
function formsInCode(src, f, { unit, part }) {
  const at = src.lineStarts[f.line - 1] + (f.column ?? 1) - 1;
  const around = unitsIn(src.blocks, at, at + 1).map(({ start, open }) => src.clean.slice(start, open));
  const levels = around.filter((head) => !/^\s*@(?!at-root\s+[^\s(]|nest\b)/i.test(head));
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
  const bad = src.isJudged ? f[BAD_BRANCHES]?.get().map(spelled) : null;
  return [...new Set(bad ?? flatSelectors(levels))].map((selector) => [own, selector, ...names].join("\0"));
}

/** What a finding stands on: `forms`, or `tag`, `part`, `name` and `content` of an element, or `isPage`. */
function placeOf(src, f, kind, about) {
  if (kind.kind === "file" || PAGE_WIDE.has(f.ruleId)) return { isPage: true };
  const told = String(f.message ?? "").replace(/\bline \d+/g, "line");
  if (f.ruleId === "dsaf/a11y-no-duplicate-id") return { forms: [told] }; // it can stand on either of the two elements
  if (!about?.part) return { forms: [about?.text ?? `${told}\0${normalizeUnit(f.snippet)}`] };
  return about.part.kind === "tag" ? { tag: about.unit, part: about.part, ...elementOf(src, about.part) } : { forms: formsInCode(src, f, about) };
}

/** A file and its findings, each with the code that it stands on. */
function readFile({ origin, path = origin, text, findings }, isJudged) {
  const src = readSource(String(text ?? "").replace(/\r\n?/g, "\n"), path); // null for a file that was not checked
  src.isJudged = isJudged;
  const found = (findings ?? []).map((f) => {
    const kind = identityKindOf(f.ruleId, true);
    const about = aboutOf(src, f, kind);
    const { start, end } = about?.part ?? { start: src.lineStarts[f.line - 1], end: src.lineStarts[f.line] };
    return { f, code: start === undefined ? "" : src.raw.slice(start, end).replace(/\s+/g, " ").trim(), ...placeOf(src, f, kind, about) };
  });
  return { origin, src, found };
}

/**
 * The findings that an edit adds, as a Map: finding -> `{ code, isChange }`: the code that it stands on, and whether a finding of the
 * same rule went away with the edit, so that this can be code that had it and changed. `after` and `before`:
 * `{ origin, path?, text, findings }` for each file, with the file that it was before the edit in `origin`.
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
    if (!groups.has(key)) groups.set(key, { tag, end: `</${name}>`, parts: new Set(), was: [], now: [] });
    return groups.get(key);
  };
  for (const [side, files] of Object.entries({ was, now })) {
    for (const x of files.flatMap(({ found }) => found)) {
      if (!x.tag) continue;
      groupOf(x).parts.add(x.part);
      groupOf(x)[side].push(x.content);
    }
  }
  const countOf = (tag) => [...was, ...now].reduce((n, { src }) => n + (unitCounts(src).get(tag) ?? 0), 0);
  /** Is the content of one of them the content of another element with this name in the files? */
  const isElsewhere = (contents, files, own, end) => {
    const others = [...new Set(contents)].filter((x) => x && !own.includes(x));
    return others.length > 0 && files.some(({ src }) => {
      const rest = own.reduce((text, x) => (x ? text.replaceAll(x, "\0") : text), (src.flat ??= flat(src.clean)));
      return others.some((x) => rest.includes(`>${x}${end}`));
    });
  };
  const isByContent = (group) => (group.isByContent ??= countOf(group.tag) > group.parts.size || isElsewhere(group.was, now, group.now, group.end) || isElsewhere(group.now, was, group.was, group.end));
  const isContainer = ({ content, name }) => !IS_LINE_RE.test(name) && (content === "" || content.includes("<"));
  // A page that is only in another place now is the page that it was.
  const pageOf = ({ origin, src }) => (was.some((o) => o.origin === origin) ? origin : was.find((o) => o.src.clean.trim() === src.clean.trim() && !now.some((n) => n.origin === o.origin))?.origin ?? origin);
  const formsOf = (file, x) => {
    const isWhole = x.tag && (NAMED_BY_CONTENT.has(x.f.ruleId) || !isContainer(x) || isByContent(groupOf(x)));
    return (x.isPage ? [pageOf(file)] : x.forms ?? [isWhole ? `${x.tag}\0${x.content}` : x.tag]).map((form) => `${x.f.ruleId}\0${form}`);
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
  for (const file of now) {
    for (const x of file.found) {
      const isOld = formsOf(file, x).map((form) => {
        const ranks = left.get(form) ?? [];
        const i = ranks.findIndex((rank) => rank >= rankOf(x.f)); // a lower tier does not stand for a higher one
        return i !== -1 && ranks.splice(i, 1).length > 0;
      });
      if (!isOld.every(Boolean)) added.set(x.f, { code: x.code });
    }
  }
  const gone = new Set([...left].filter(([, ranks]) => ranks.length > 0).map(([form]) => form.split("\0")[0]));
  for (const [f, about] of added) about.isChange = gone.has(f.ruleId);
  return added;
}
