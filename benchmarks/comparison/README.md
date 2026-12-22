# Comparison Harness — DSAF (Design System Audit Framework)

Runs DSAF (`dsaf runtime`) and seven accessibility scanners on identical web pages, on the same machine, in the same Chromium binary, scored under one uniform rule. Results write to `results.json` and update the generated tables in [../accuracy/COMPARISON.md](../accuracy/COMPARISON.md).

This harness is repository-only (excluded from `@cyberskill/dsaf` npm packages and `npm test`), with its own private `package.json` pinning exact competitor versions.

## Reproducing the benchmark

```sh
cd benchmarks/comparison
PUPPETEER_SKIP_DOWNLOAD=1 npm ci    # Install comparison tools, Playwright, and axe-core (~290 MB)
npx playwright install chromium     # Install the shared Chromium binary
node run.mjs                        # Run all 8 tools (~21 minutes); updates results.json and COMPARISON.md
node run.mjs --only dsaf            # Re-run a single tool and merge into results.json
node run.mjs --write-md             # Regenerate COMPARISON.md tables from existing results.json
node run.mjs --cases                # Rebuild cases.json
node run.mjs --self-test            # Unit-test scoring logic offline without browser install
```

Available `--only` identifiers: `dsaf`, `axe-core`, `pa11y`, `htmlcs`, `ibm`, `qualweb`, `alfa`, `lighthouse`.

Requires **Node.js 20 or later**, `git`, and network access during initial ACT test download and IBM accessibility-checker rule archive initialization. With `DSAF_OFFLINE=1`, a run that includes the `ibm` tool stops before it starts, because that tool always downloads its rule archive. Pages serve locally over `127.0.0.1`. Failures to start or page errors are logged under `"Not scored"` rather than penalized as misses or credited as passes.

## Page corpus (`cases.json`, 78 pages)

| Set | Count | Source | Ground truth |
|---|---|---|---|
| `forensic` | `21` defect, `5` clean | `../accuracy/forensic/pkg2/` | `../accuracy/forensic/labels.json` |
| `act` | `24` defect, `23` clean | Official W3C Accessibility Conformance Testing (ACT) Rules test cases | ACT expected outcome (`failed` = defect, `passed` = clean) |
| `controls` | `5` clean | Clean control pages from `../accuracy/forensic/pkg1/` | `../accuracy/forensic/labels.json` |

**Not a blind test.** The `forensic` pages (and the `controls`) come from two third-party benchmark packages that measured DSAF `0.18.0`, and DSAF's rules were later fixed against these same pages. The per-case notes in [../accuracy/forensic/labels.json](../accuracy/forensic/labels.json) record what `0.18.0` did: of the 21 defect pages in the `forensic` set it did not report the expected rule on at least 5 (keyboard trap, `nowrap` zoom clipping, menu keyboard handling, diacritic clipping, focus hidden under a sticky header), and it wrongly reported at least 2 of the 5 clean pages. The blind result was therefore at most 16 of 21, against 20 of 21 now. No complete blind run was kept, so no exact blind score can be given.

For the `act` subset, the first two `failed` and first two `passed` HTML test cases (sorted by test case identifier) are selected for 12 core ACT rules (`b5c3f8` has only one `passed` HTML case):

| ACT rule | Rule name |
|---|---|
| `23a2a8` | Image has non-empty accessible name |
| `2779a5` | HTML page has non-empty title |
| `4e8ab6` | Element with role attribute has required states and properties |
| `59796f` | Image button has non-empty accessible name |
| `5f99a7` | ARIA attribute is defined in WAI-ARIA |
| `6a7281` | ARIA state or property has valid value |
| `97a4e1` | Button has non-empty accessible name |
| `b5c3f8` | HTML page has lang attribute |
| `bf051a` | HTML page lang attribute has valid language tag |
| `c487ae` | Link has non-empty accessible name |
| `cae760` | Iframe element has non-empty accessible name |
| `e086e5` | Form field has non-empty accessible name |

W3C ACT cases are fetched from `w3c/wcag-act-rules` (commit pinned in `../accuracy/lib.mjs`), cached in `../accuracy/.cache/`, and governed by the W3C Document License. Repository-only self-test pairs (`../accuracy/forensic/dsaf/`) and external W3C Before and After Demonstration pages without verified redistribution licensing are excluded.

## Scoring methodology

- **Strict rule (headline metrics):** For the seven other tools (and for `axe/*` findings emitted by DSAF), a page counts as reported if the tool emits at least one violation- or error-level finding mapped to a Web Content Accessibility Guidelines (WCAG) Level A or AA requirement. Advisory, best-practice, `needsReview`, `cantTell`, `incomplete`, `warning`, and `notice` results do not count. For DSAF's own rules, every `Floor` and `Reflex` finding counts (some enforce visual craft or design-system engineering beyond WCAG Level A or AA). A reported defect page counts as a true positive; a reported clean page counts as a false positive.
- **Loose variant (sensitivity check in `results.json`):** Counts any error- or warning-level finding regardless of WCAG A/AA mapping (still excluding `needsReview`, `cantTell`, `incomplete`, and `notice`).

| Tool | Strict inclusion | Loose variant adds |
|---|---|---|
| `dsaf` | `Floor` and `Reflex` findings; `axe/*` violations carrying WCAG A/AA tags below | `Finish` findings and non-WCAG `axe/*` findings (`needsReview` excluded) |
| `axe-core` | `violations` tagged `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, or `wcag22aa` | All other `violations` (best practices) |
| `pa11y` | `error` issues (all HTML_CodeSniffer errors plus WCAG-tagged axe errors) | `warning` issues and untagged axe errors |
| `HTML_CodeSniffer` | `error` messages | `warning` messages (`notice` excluded) |
| `IBM accessibility-checker` | `violation` entries under `WCAG_2_2` policy | `potentialviolation` and `recommendation` entries |
| `QualWeb` | `failed` ACT-rules assertions carrying WCAG A or AA criteria | `failed` WCAG techniques/best practices and `warning` outcomes |
| `Siteimprove Alfa` | `failed` outcomes mapped to WCAG A or AA criteria | `failed` outcomes for unmapped rules (`cantTell` excluded) |
| `Lighthouse` | Failed accessibility audits whose axe rule carries WCAG A/AA tags | All other failed accessibility audits |

All tools use default settings at WCAG AA conformance (`pa11y` runs both HTML_CodeSniffer and axe runners; `dsaf` runs `dsaf runtime <url> --json --profile strict`).

## Lockfile maintenance

Because `scripts/verify-repo.mjs` rejects email-like strings in committed files, strip any npm `deprecated` metadata notices containing email addresses after updating `package-lock.json`:

```sh
node -e 'const fs=require("node:fs"),f="package-lock.json",l=JSON.parse(fs.readFileSync(f));for(const p of Object.values(l.packages))delete p.deprecated;fs.writeFileSync(f,JSON.stringify(l,null,2)+"\n")'
```
