/**
 * Shared markup lexing helpers (zero external dependencies), used by source-lexer.mjs and dsaf-hook.mjs.
 */

/**
 * Whether the open tag `text` ("<name ...>", ending in ">") closes itself, by the same reading as the attribute parser:
 * a "/" before ">" (JSX allows whitespace between them) self-closes unless it belongs to an unquoted attribute value,
 * which HTML ends only at whitespace or ">" (`<a href=/x/>` and `<a href=/x/ >` keep their content; `<br/>` and
 * `<img src=/a.png alt="x"/>` close). Quoted values and `{...}` expressions are skipped. Svelte (`svelte: true`) ends
 * an unquoted value at an adjacent "/>" as well, so `<Comp prop=foo/>` closes there (`<Comp prop=foo/ >` does not).
 */
export function openTagSelfCloses(text, { svelte = false } = {}) {
  const s = String(text || "");
  let p = s.length - 1;
  if (s[p] !== ">") return false;
  p--;
  while (p >= 0 && /\s/.test(s[p])) p--;
  if (p < 1 || s[p] !== "/") return false;
  const nm = /^<\/?[^\s/>{]*/.exec(s);
  let unquotedFrom = -1;
  let brace = 0;
  let q = null;
  for (let i = nm ? nm[0].length : 1; i < p; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\") i++;
      else if (c === q) q = null;
      continue;
    }
    if (brace > 0) {
      if (c === '"' || c === "'" || c === "`") q = c;
      else if (c === "{") brace++;
      else if (c === "}") brace--;
      continue;
    }
    if (unquotedFrom !== -1) {
      if (/\s/.test(c)) unquotedFrom = -1;
      continue;
    }
    if (c === "{") brace++;
    else if (c === '"' || c === "'") q = c;
    else if (c === "=") {
      let k = i + 1;
      while (k < p && /\s/.test(s[k])) k++;
      if (!/["'{`]/.test(s[k])) {
        unquotedFrom = k;
        i = k;
      }
    }
  }
  return unquotedFrom === -1 || (svelte && s[p + 1] === ">");
}
