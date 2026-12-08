# Third-party notices

DSAF ships no third-party packages. It contains implementations of, or data derived from, the following published work.

| Item | Where | Source and licence | Status |
|---|---|---|---|
| APCA-W3 contrast algorithm (0.1.9) | `skill/scripts/audit-runtime.mjs`, `audit-tokens.mjs`, `audit-design-md.mjs` | Myndex / APCA-W3, <https://github.com/Myndex/apca-w3>, W3C licence with trademark conditions for the name "APCA" | **Needs legal review before general availability**: confirm the reimplementation and the use of the name meet the licence terms |
| Colour-vision-deficiency simulation matrices | `skill/scripts/audit-runtime.mjs`, `audit-tokens.mjs` | Machado, Oliveira, Fernandes (2009), "A Physiologically-based Model for Simulation of Color Vision Deficiency", IEEE TVCG | Published numerical data, cited |
| WAI-ARIA Authoring Practices pattern contracts | `skill/scripts/audit-runtime.mjs` | W3C WAI-ARIA APG, <https://www.w3.org/WAI/ARIA/apg/>, W3C Software and Document licence | Behavioural requirements re-expressed as checks |
| WCAG 2.2 success criteria references | `skill/scripts/rule-metadata.mjs` | W3C, <https://www.w3.org/TR/WCAG22/> | Identifiers and levels only |

Not shipped, used only when present or in this repository:

| Item | Use | Licence |
|---|---|---|
| axe-core | Loaded at run time from the user's own installation for `dsaf runtime` | MPL-2.0 |
| Playwright | Drives the browser for `dsaf runtime`, from the user's own installation | Apache-2.0 |
| W3C ACT rules test cases | Fetched by `benchmarks/accuracy/run-act.mjs` at a pinned commit; not committed, not in the npm package | W3C Software and Document licence |
| Forensic fixtures | `benchmarks/accuracy/forensic/`, from two benchmark packages commissioned for this project; not in the npm package | Project-owned |
