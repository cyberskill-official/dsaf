# Security policy

## Supported versions

Security fixes go into the latest release. Older releases are not patched. Upgrade to the latest release and, if needed, pin behaviour with `--rule-set` and `--profile strict`.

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

The static audit reads the target directory and sends nothing over the network. Reports are written to the paths you pass or to stdout. A few files are written outside the repository, such as the update-check cache in `~/.dsaf/` and the skill and MCP entries that `dsaf setup` installs for the user.

Without being given an address, DSAF makes one kind of request: a version lookup against the npm registry. `DSAF_NO_UPDATE_CHECK=1` turns off the update notice, and `DSAF_OFFLINE=1` stops the lookup in every command. Browser checks drive a local browser through Playwright, if you have installed it, and that browser opens the URLs you give it.

[Network and privacy](docs/network-and-privacy.md) lists every request and every path written outside the repository.
