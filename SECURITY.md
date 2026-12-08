# Security policy

## Supported versions

Security fixes go into the latest `0.x` release. Older `0.x` releases are not patched; upgrade and, if needed, pin behaviour with `--rule-set` and `--profile strict`.

## Reporting a vulnerability

Report privately through GitHub: <https://github.com/cyberskill-official/dsaf/security/advisories/new>. Please do not open a public issue.

Include the DSAF version (`dsaf version`), the command you ran, and the smallest input that shows the problem.

| Step | Target |
|---|---|
| Acknowledgement | within 3 working days |
| Assessment and severity | within 10 working days |
| Fix or mitigation for high severity | within 30 days |
| Public advisory | with the fixed release |

## Scope

In scope: path handling in the CLI and the MCP server tools, commands that write files (`fix --apply`, `setup`, `hook install`, `update`), child processes started by DSAF, HTML report escaping, the GitHub Action (`action.yml`), and the published npm package.

Out of scope: findings DSAF reports about your own code, and denial of service from inputs larger than the documented limits (see "Exit codes and coverage" in the README).

## What DSAF does on your machine

DSAF reads the target directory and writes only where an output flag points. It makes one outbound request, the update check, which `DSAF_NO_UPDATE_CHECK=1` disables. Runtime checks drive a local browser through Playwright when you install it.
