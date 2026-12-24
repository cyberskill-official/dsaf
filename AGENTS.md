# Working in `cyberskill-official/dsaf` (Humans and AI Agents)

**PUBLIC** repository for `@cyberskill/dsaf` (Design System Audit Framework): zero-dependency CLI (`bin/dsaf.mjs`), 16-tool stdio MCP server, Agent Skill, GitHub Action (`action.yml`), Claude plugin, and VitePress documentation site.

## Directory Map (SSOT vs. Generated)

| Path | Role | Edit Rule |
|---|---|---|
| `skill/` | **Canonical SSOT** for skill, rules, checks, MCP server, and `resources/preview-shell.html` | Author changes here (zero npm dependencies allowed) |
| `plugins/dsaf/` & `.claude-plugin/marketplace.json` | Claude plugin bundle mirrored from `skill/` | **Auto-generated** via `node scripts/sync-claude-plugin.mjs` — never hand-edit. Regenerated in the release commit only (`scripts/bump-version.mjs` runs the sync): do not run the sync in a feature or fix pull request, and expect the mirror to lag `skill/` between releases |
| `docs/rules-reference.md` | Generated rule catalog | **Auto-generated** via `node scripts/generate-rule-docs.mjs` from the rule records (`meta` in `skill/scripts/rules/`, `skill/scripts/legacy-rules.mjs`) |
| `docs/public/demo/preview-shell.html` | Live VitePress preview demo | Must stay byte-identical to `skill/resources/preview-shell.html` |
| `bin/`, `schemas/`, `tests/`, `benchmarks/` | CLI entrypoint, JSON schemas, test suite, W3C ACT & forensic accuracy ratchets | Keep `tests/rules/`, `tests/schemas/`, `tests/api/`, and accuracy ratchets green |
| `.github/workflows/` | `ci.yml`, `cla.yml`, `pages.yml`, `publish.yml` | Keep `publish.yml` & `pages.yml` free of `push` triggers; use `actions/signed-commit@main`; keep `release-npm-publish` (it runs with `id-token: write`) pinned to a full commit SHA |

## Hard Invariants & Forbidden Edits

1. **Zero root runtime dependencies:** Keep root `package.json` dependency-free and keep `package.json#files` strictly whitelisted (`bin/`, `skill/`, `schemas/`, `README.md`, `RELEASE_NOTES.md`, `LICENSE`) so `docs/`, `scripts/`, `tests/`, `plugins/`, and `action.yml` never leak into `npm pack`.
2. **Public leak guard (`PRIVATE_LEAK_RE`):** Never commit host user paths, file-scheme URIs, internal emails, or `.DS_Store` files anywhere in the repo (`scripts/verify-repo.mjs` fails hard).
3. **Rule change requirements:** New gating rules ship with `maturity: "experimental"` first, include at least one failing fixture and one clean control fixture, put the metadata in the rule module's `meta` and register it with one line in `skill/scripts/rules/index.mjs` (legacy inline rules: one record in `skill/scripts/legacy-rules.mjs`), and regenerate `docs/rules-reference.md` and the quoted rule counts (`node scripts/generate-rule-docs.mjs`). The release that promotes a rule to `maturity: "stable"` also sets `stableSince: "<that release>"` in its metadata, so that `--rule-set` pins written before the promotion do not start to block on it.
4. **Release, CLA & Version Parity:** Follow Monotonic CalVer (`YYYY.M.INT`) and `RELEASE_NOTES.md` parity (`node scripts/bump-version.mjs --check`). Merging to `main` never ships releases (`publish.yml` is manual `workflow_dispatch`; `pages.yml` is `workflow_call` / `workflow_dispatch`). All PRs use merge commits only (`--merge`, never `--squash` or `--rebase`) so original signed commit SHAs remain verifiable on `main`. Keep `.github/workflows/cla.yml` read-only (`cla-check.yml@main`) and keep the CLA checkbox in `.github/PULL_REQUEST_TEMPLATE.md`.

## Audit and Fix Loop

When asked to audit or review the repository and fix the findings in rounds, follow these rules. The stop rule is temporary: it holds until a maintainer changes this section.

1. **Round:** independent reviewers, who did not write the code, cover all six areas on one commit: accessibility scan; style scan and guardrail checker; tokens, `dsaf fix` and runtime; MCP server, installers and hooks; the gate and baselines; Action, CI, release and docs. A finding counts only when it was reproduced.
2. **Severity:**
   - **High:** the gate passes what it must block, a crash or hang on plausible input, data loss, a security boundary that does not hold, or a broken release, install or Action.
   - **Medium:** a wrong result on realistic input, a regression against the last release, a false statement in the docs about behaviour, or a test that cannot fail or is flaky.
   - **Low:** a smaller real defect, such as a misleading message, a missing doc or dead code.
   - Never lower a severity to end the loop.
3. **Stop:** the loop ends when two full rounds in a row, each with new reviewers, report no high and no medium finding. Fix every high and medium finding, old ones included, on the same branch; the count of clean rounds then starts again at zero.
4. **Low findings:** do not fix them in the running loop. Record them in the open GitHub issue "Audit loop: low findings" (create it when there is none), one checkbox each with the input, the actual and the expected result, and the file. The issue is public: no local paths, no names of private projects, and no security problem that is still open.
5. **Next loop:** fix the open boxes of that issue first, then start round 1.

## Local Verification Commands

```sh
npm test                                         # Full integrity, self-tests, schemas, API & leak guards
node benchmarks/accuracy/run-act.mjs --check
node benchmarks/accuracy/run-forensic.mjs --check
node benchmarks/design-system/run.mjs --check
node scripts/bump-version.mjs --check
node scripts/sync-claude-plugin.mjs --check        # Release preflight only: fails between releases, when skill/ is ahead of the mirror
npm --prefix docs ci && npm --prefix docs run build
```

## Canonical References

- [Contributing Guide](CONTRIBUTING.md)
- [Releasing & Compatibility](docs/releasing.md)
- [CyberSkill Org Standards (`cyberskill-official/.github`)](https://github.com/cyberskill-official/.github/blob/main/docs/README.md#-organization-standards)
