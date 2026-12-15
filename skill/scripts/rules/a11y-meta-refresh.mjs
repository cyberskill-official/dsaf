/** dsaf/a11y-meta-refresh: `<meta http-equiv="refresh">` with a delay refreshes or redirects before users finish (WCAG 2.2.1). */
import { attrValue, defineRule } from "../rule-api.mjs";

const TWENTY_HOURS = 72000; // WCAG 2.2.1 exception: a time limit longer than 20 hours

/** Delay in seconds of a refresh `content` value, following the HTML "shared declarative refresh steps"; null when it is not valid. */
export function refreshDelay(content) {
  const s = String(content);
  let i = 0;
  while (i < s.length && /[\t\n\f\r ]/.test(s[i])) i++;
  const start = i;
  while (i < s.length && s[i] >= "0" && s[i] <= "9") i++;
  const digits = s.slice(start, i);
  if (digits === "" && s[i] !== ".") return null;
  while (i < s.length && ((s[i] >= "0" && s[i] <= "9") || s[i] === ".")) i++;
  if (i < s.length && !/[;,\t\n\f\r ]/.test(s[i])) return null;
  return digits === "" ? 0 : Number.parseInt(digits, 10);
}

export default defineRule({
  meta: {
    id: "dsaf/a11y-meta-refresh",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "<meta http-equiv='refresh'> refreshes or redirects the page after a delay.",
    help: "Redirect on the server (HTTP 301/302) or with a delay of 0; for periodic updates, refresh content in place and let users pause it.",
    basis: "wcag-failure",
    standards: [{ spec: "WCAG 2.2", sc: "2.2.1", level: "A" }],
    rationale: "A timed refresh or redirect moves users away while they are still reading or filling in a form, and screen-reader users lose their place without warning.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["jsx", "html"],
  },
  create(context) {
    const isJsx = /\.[cm]?[jt]sx?$/i.test(context.filePath || "");
    const deciders = []; // browsers act on the first valid refresh declaration per active document tree
    const guardChain = (node) => {
      const out = [];
      for (let cur = node; cur; cur = cur.parent) {
        if (Array.isArray(cur.branchGuards)) {
          for (let i = cur.branchGuards.length - 1; i >= 0; i--) out.push(cur.branchGuards[i]);
        } else if (cur.branchGuard) {
          out.push(cur.branchGuard);
        }
      }
      return out;
    };
    const rootOf = (node) => {
      let cur = node;
      while (cur && cur.parent) cur = cur.parent;
      return cur;
    };
    const isShadowedByPrior = (node, guards) => {
      const root = isJsx ? rootOf(node) : null;
      return deciders.some((prev) => {
        if (isJsx && prev.root !== root) return false;
        return prev.guards.every((pg) => guards.some((cg) => cg.at === pg.at && cg.kind === pg.kind));
      });
    };
    return {
      element(node) {
        if (!node.isNative || node.tag !== "meta" || node.hasSpread) return;
        const equiv = attrValue(node.byBase.get("http-equiv") || node.byBase.get("httpequiv"));
        if (equiv === null || equiv.trim().toLowerCase() !== "refresh") return;
        const guards = guardChain(node);
        if (isShadowedByPrior(node, guards)) return;
        const contentAttr = node.byBase.get("content");
        const content = attrValue(contentAttr);
        if (content === null) {
          if (contentAttr) deciders.push({ root: isJsx ? rootOf(node) : null, guards }); // dynamic value in this branch leaves later unconditional/same-branch ones unjudged
          return;
        }
        const delay = refreshDelay(content);
        if (delay === null) return;
        deciders.push({ root: isJsx ? rootOf(node) : null, guards });
        if (delay > 0 && delay <= TWENTY_HOURS) {
          const kind = /[;,]\s*(?:url\s*=\s*)?\S/i.test(content) ? "redirects" : "refreshes";
          context.report({ offset: contentAttr.offset, message: `\`<meta http-equiv="refresh">\` ${kind} the page after ${delay} second${delay === 1 ? "" : "s"}; redirect on the server or with a delay of 0.` });
        }
      },
    };
  },
});
