# Comparison harness

Runs dsaf and seven other accessibility tools on the same pages, on one machine, in one browser, and scores them
with one rule. The results are in `results.json` and in the tables of
[../accuracy/COMPARISON.md](../accuracy/COMPARISON.md), which this harness writes.

This directory is not part of the published package. Its `package.json` is private and pins the other tools at
exact versions. Nothing here runs in `npm test`.

## Reproduce

```sh
cd benchmarks/comparison
PUPPETEER_SKIP_DOWNLOAD=1 npm ci    # the other tools, Playwright and axe-core (about 290 MB)
npx playwright install chromium     # the one browser every tool uses
node run.mjs                        # all tools, about 21 minutes; writes results.json and the tables in COMPARISON.md
node run.mjs --only dsaf            # re-run one tool and merge it into results.json
node run.mjs --write-md             # rewrite the tables from results.json without running anything
node run.mjs --cases                # rebuild cases.json
node run.mjs --self-test            # check the scoring code; needs no install and no browser
```

Tool ids for `--only`: `dsaf`, `axe-core`, `pa11y`, `htmlcs`, `ibm`, `qualweb`, `alfa`, `lighthouse`.

The run needs Node 20 or later, `git`, and network access twice: the first run downloads the ACT test cases
(see below), and IBM accessibility-checker downloads its rule archive each time it starts. The pages themselves are
served from a static server on `127.0.0.1`, so every tool gets the same URL. Tools run one after another.

A tool that fails to load or start is written to `results.json` as `not run` with the error. A page on which a tool
throws is recorded with the error and counted as "not scored", not as a miss or a pass.

## Pages

`cases.json` lists 78 pages in three sets.

| Set | Pages | Source | Labels |
|---|---|---|---|
| forensic | 21 with a defect, 5 clean | `../accuracy/forensic/pkg2/`, vendored from a third-party benchmark package | `../accuracy/forensic/labels.json` |
| act | 24 with a defect, 23 clean | official W3C ACT rules test cases, downloaded at run time | the ACT expectation: `failed` is a defect, `passed` is clean |
| controls | 5 clean | clean pages of `../accuracy/forensic/pkg1/` | `labels.json` |

The ACT sample is fixed by rule, not by result. For each of 12 ACT rules it takes the first two `failed` and the
first two `passed` HTML cases in order of test case id. One rule (`b5c3f8`) has a single `passed` case. The rules:

| ACT rule | Name |
|---|---|
| 23a2a8 | Image has non-empty accessible name |
| 2779a5 | HTML page has non-empty title |
| 4e8ab6 | Element with role attribute has required states and properties |
| 59796f | Image button has non-empty accessible name |
| 5f99a7 | ARIA attribute is defined in WAI-ARIA |
| 6a7281 | ARIA state or property has valid value |
| 97a4e1 | Button has non-empty accessible name |
| b5c3f8 | HTML page has lang attribute |
| bf051a | HTML page lang attribute has valid language tag |
| c487ae | Link has non-empty accessible name |
| cae760 | Iframe element has non-empty accessible name |
| e086e5 | Form field has non-empty accessible name |

The ACT cases come from `w3c/wcag-act-rules` at the commit pinned in `../accuracy/lib.mjs`, are published under the
W3C Document License, and are cached in `../accuracy/.cache/`. They are not vendored here.

Not included: the `dsaf/` pairs under `../accuracy/forensic/`, which are dsaf's own self-test pages, and the pages
of the W3C Before and After Demonstration, which the earlier comparison used. No licence check was made for
redistributing those, so they are neither vendored nor fetched.

## Scoring

A page counts as reported when the tool emits at least one finding at its violation or error level that maps to a
WCAG A or AA requirement. Best-practice and advisory rules, and the needs-review, cantTell, incomplete, warning and
notice levels, do not count. A reported page with a labelled defect is a true positive; a reported clean page is a
false positive. The tool does not have to name the labelled defect.

`results.json` also carries a loose variant: at least one finding at error or warning level, mapped to WCAG or not.
Needs-review, cantTell, incomplete and notice levels count in neither.

| Tool | Strict | Loose adds |
|---|---|---|
| dsaf | findings at the Floor or Reflex tier; an `axe/*` finding only when the axe rule has one of the tags below | Finish tier, other `axe/*` findings. `needsReview` never counts. |
| axe-core | `violations` of rules tagged `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa` or `wcag22aa` | other `violations` (best practice). `incomplete` never counts. |
| pa11y | issues of type `error`: every HTML_CodeSniffer code, and axe codes with one of those tags | type `warning`, and axe errors without a tag |
| HTML_CodeSniffer | messages of type error | type warning. Notices never count. |
| IBM accessibility-checker | level `violation` under the `WCAG_2_2` policy | `potentialviolation`, `recommendation` |
| QualWeb | `failed` assertions of the ACT rules module with an A or AA criterion | `failed` WCAG techniques and best practices, and `warning` outcomes |
| Siteimprove Alfa | `failed` outcomes of rules with a WCAG criterion at A or AA | `failed` outcomes of other rules. `cantTell` never counts. |
| Lighthouse | failed accessibility audits whose axe rule has one of those tags | other failed accessibility audits |

The axe tags are looked up in the pinned axe-core, for pa11y and Lighthouse as well, which bundle other axe-core
versions.

Each tool runs with its defaults apart from the conformance level (AA). pa11y runs with both of its runners.
dsaf runs as `dsaf runtime <url> --json --profile strict`, the flags of `../accuracy/run-forensic-runtime.mjs`.

## Updating the lockfile

`scripts/verify-repo.mjs` rejects e-mail-like strings in repository files, and npm copies package deprecation
notices, one of which contains an address, into the lockfile. After any `npm install` here, remove them:

```sh
node -e 'const f="package-lock.json",l=JSON.parse(fs.readFileSync(f));for(const p of Object.values(l.packages))delete p.deprecated;fs.writeFileSync(f,JSON.stringify(l,null,2)+"\n")'
```

The notices are informational; `npm ci` does not read them.
