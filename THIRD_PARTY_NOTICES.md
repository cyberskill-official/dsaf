# Third-party notices

DSAF ships no third-party packages. It contains implementations of, or data derived from, the following published work.

| Item | Where | Source and licence | Status |
|---|---|---|---|
| Colour-vision-deficiency simulation matrices | `skill/scripts/audit-runtime.mjs`, `audit-tokens.mjs` | Machado, Oliveira, Fernandes (2009), "A Physiologically-based Model for Simulation of Color Vision Deficiency", IEEE TVCG | Published numerical data, cited |
| WAI-ARIA Authoring Practices pattern contracts | `skill/scripts/audit-runtime.mjs` | W3C WAI-ARIA APG, <https://www.w3.org/WAI/ARIA/apg/>, W3C Software and Document licence | Behavioural requirements re-expressed as checks |
| WCAG 2.2 success criteria references | `skill/scripts/rule-metadata.mjs` | W3C, <https://www.w3.org/TR/WCAG22/> | Identifiers and levels only |

Not shipped, used only when present or in this repository:

| Item | Use | Licence |
|---|---|---|
| axe-core | Loaded at run time from the user's own installation for `dsaf runtime` | MPL-2.0 |
| Playwright | Drives the browser for `dsaf runtime`, from the user's own installation | Apache-2.0 |
| W3C ACT rules test cases | Fetched by `benchmarks/accuracy/run-act.mjs` at a pinned commit; not committed, not in the npm package | W3C Software and Document licence |
| Field precision corpus (five open-source apps) | Fetched by `benchmarks/field/run.mjs` at pinned commits listed in `benchmarks/field/corpus.json`; not committed except the text of single flagged lines in `labels.json`, not in the npm package | MIT |
| Forensic fixtures | `benchmarks/accuracy/forensic/`, from two benchmark packages commissioned for this project; not in the npm package | Project-owned |
