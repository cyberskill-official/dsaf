/** dsaf/a11y-td-headers-attr: every id in a cell's `headers` must name another cell of the same table (WCAG 1.3.1). */
import { attrValue, defineRule } from "../rule-api.mjs";

const TABLE_ROLES = new Set(["", "table", "grid", "treegrid"]);

export default defineRule({
  meta: {
    id: "dsaf/a11y-td-headers-attr",
    tier: "floor",
    defaultLevel: "error",
    shortDescription: "Table cell headers attribute refers to an id that is not another cell of the same table.",
    help: "List only ids of <th> or <td> cells in the same <table> in headers (not the cell's own id, and not ids of spans or other tables).",
    basis: "wcag-failure",
    standards: [{ spec: "WCAG 2.2", sc: "1.3.1", level: "A" }],
    rationale: "Screen readers announce the cells named in headers when users move through a data table; an id that points nowhere, or outside the table, leaves the cell without its headers.",
    fixable: false,
    maturity: "experimental",
    since: "2026.12.6",
    domains: ["jsx", "html"],
    personaGroup: "tables",
  },
  create(context) {
    return {
      element(node) {
        if (!node.isNative || node.tag !== "table" || node.hasSpread || node.notRendered) return;
        const role = attrValue(node.byBase.get("role"));
        if (node.byBase.has("role") && (role === null || !TABLE_ROLES.has(role.trim().toLowerCase().split(/\s+/)[0] || ""))) return;
        if (node.isHidden) return;
        const cellIds = new Set();
        const withHeaders = [];
        const stack = [];
        for (let i = (node.children || []).length - 1; i >= 0; i--) stack.push(node.children[i]);
        while (stack.length > 0) {
          const ch = stack.pop();
          if (!ch.isNative || ch.hasSpread) return; // a component or spread may add cells or ids: the table is not judged
          if (ch.tag === "table") continue; // a nested table has its own cells
          const isCell = ch.tag === "td" || ch.tag === "th";
          if (isCell) {
            const idAttr = ch.byBase.get("id");
            if (idAttr) {
              const id = attrValue(idAttr);
              if (id === null) return;
              if (id.trim()) cellIds.add(id.trim());
            }
            const headers = ch.byBase.get("headers");
            if (headers) {
              const value = attrValue(headers);
              if (value !== null) {
                withHeaders.push({ cell: ch, headers, tokens: value.trim().split(/\s+/).filter(Boolean), ownId: (attrValue(idAttr) || "").trim() });
              }
            }
          }
          for (let i = (ch.children || []).length - 1; i >= 0; i--) stack.push(ch.children[i]);
        }
        withHeaders.sort((a, b) => (a.headers.offset ?? a.cell.start ?? 0) - (b.headers.offset ?? b.cell.start ?? 0));
        if (withHeaders.length === 0 || context.hasOpenContent(node, /^(?:td|th|caption)$/)) return; // the header row can come from elsewhere
        for (const { cell, headers, tokens, ownId } of withHeaders) {
          const self = tokens.find((t) => t === ownId);
          const missing = tokens.filter((t) => t !== ownId && !cellIds.has(t));
          if (self) {
            context.report({ offset: headers.offset, message: `\`<${cell.tag} headers>\` names the cell's own id \`${self}\`; list the header cells instead.` });
          } else if (missing.length > 0) {
            context.report({ offset: headers.offset, defectCount: missing.length, message: `\`<${cell.tag} headers>\` refers to ${missing.map((t) => `\`${t}\``).join(", ")}, which ${missing.length === 1 ? "is" : "are"} not ${missing.length === 1 ? "a cell" : "cells"} of this table.` });
          }
        }
      },
    };
  },
});
