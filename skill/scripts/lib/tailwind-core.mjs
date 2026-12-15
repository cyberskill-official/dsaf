/**
 * Shared Tailwind arbitrary value & variant bracket helpers (zero external dependencies).
 */

/**
 * Extract the outermost `[...]` arbitrary payload of a Tailwind token (respecting quotes and backslash escapes).
 */
export function extractTwArbitraryBracket(tok) {
  const s = String(tok || "");
  let b = 0;
  let p = 0;
  let q = null;
  let lastColon = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === "\\" && i + 1 < s.length) {
        i++;
        continue;
      }
      if (ch === q) q = null;
      continue;
    }
    if ((b > 0 || p > 0) && (ch === "'" || ch === '"')) {
      q = ch;
      continue;
    }
    if (ch === "(") p++;
    else if (ch === ")" && p > 0) p--;
    else if (ch === "[") b++;
    else if (ch === "]" && b > 0) b--;
    else if (ch === ":" && b === 0 && p === 0) lastColon = i;
  }
  const base = lastColon === -1 ? s : s.slice(lastColon + 1);
  const openIdx = base.indexOf("[");
  if (openIdx === -1) return null;
  let depth = 0;
  let bq = null;
  for (let i = openIdx; i < base.length; i++) {
    const ch = base[i];
    if (bq) {
      if (ch === "\\" && i + 1 < base.length) {
        i++;
        continue;
      }
      if (ch === bq) bq = null;
      continue;
    }
    if (depth > 0 && (ch === "'" || ch === '"')) {
      bq = ch;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return base.slice(openIdx + 1, i);
    }
  }
  return null;
}

/**
 * Scan Tailwind arbitrary variant spans containing `#` (e.g., `group-[:has(#x)]:`, `[@media(...)]:`), returning `[start, end)`
 * pairs in linear time (avoids O(n^2) re-scanning on unclosed `[` sequences).
 */
export function scanTwHashVariantSpans(src) {
  const spans = [];
  const str = String(src || "");
  if (!str.includes("#") || !str.includes("[")) return spans;
  const BT_CH = "`";
  const memoEnd = new Int32Array(str.length);
  const memoHash = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    if (i > 0 && str[i - 1] !== BT_CH && !/[\s"'`:!]/.test(str[i - 1])) continue;
    let p = i;
    if (str[p] === "@") p++;
    while (p < str.length && /[a-z0-9_-]/i.test(str[p])) p++;
    if (p >= str.length || str[p] !== "[") continue;
    if (memoEnd[p] === -1) continue;
    let closeK = memoEnd[p] > 0 ? memoEnd[p] : -1;
    let hasHash = closeK !== -1 ? Boolean(memoHash[p]) : false;
    if (closeK === -1) {
      const stack = [p];
      let k = p + 1;
      let q = null;
      let valid = true;
      let lastHash = -1;
      while (k < str.length && stack.length > 0) {
        const ch = str[k];
        if (ch === "\n" || ch === "\r" || ch === BT_CH) {
          valid = false;
          break;
        }
        if (ch === "#") lastHash = k;
        if (q) {
          if (ch === "\\" && k + 1 < str.length) {
            k += 2;
            continue;
          }
          if (ch === q) q = null;
          k++;
          continue;
        }
        if (ch === "\\" && k + 1 < str.length) {
          if (str[k + 1] === "\n" || str[k + 1] === "\r") {
            valid = false;
            break;
          }
          k += 2;
          continue;
        }
        if (ch === '"' || ch === "'") {
          q = ch;
          k++;
          continue;
        }
        if (ch === " " || ch === "\t") {
          valid = false;
          break;
        }
        if (ch === "[") {
          const mEnd = memoEnd[k];
          if (mEnd === -1) {
            valid = false;
            break;
          }
          if (mEnd > 0) {
            if (memoHash[k]) lastHash = mEnd;
            k = mEnd + 1;
            continue;
          }
          stack.push(k);
        } else if (ch === "]") {
          const openPos = stack.pop();
          memoEnd[openPos] = k;
          if (lastHash > openPos) memoHash[openPos] = 1;
          if (stack.length === 0) {
            closeK = k;
            hasHash = lastHash > openPos;
            break;
          }
        }
        k++;
      }
      if (!valid || stack.length > 0) {
        for (let sIdx = 0; sIdx < stack.length; sIdx++) memoEnd[stack[sIdx]] = -1;
        continue;
      }
    }
    if (!hasHash) continue;
    let end = closeK + 1;
    if (end < str.length && str[end] === "/") {
      end++;
      while (end < str.length && /[a-z0-9_-]/i.test(str[end])) end++;
    }
    if (end < str.length && str[end] === ":") {
      spans.push([i, end + 1]);
      i = end;
    }
  }
  return spans;
}
