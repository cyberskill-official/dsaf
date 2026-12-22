# Security Policy

## Supported versions

Security patches apply to the latest release of `@cyberskill/dsaf`. Earlier releases do not receive backported security fixes. Upgrade to the latest version and pin rule gates with `--rule-set` if needed to maintain stable build behavior.

## Reporting a vulnerability

Report vulnerabilities privately through GitHub Security Advisories at <https://github.com/cyberskill-official/dsaf/security/advisories/new>. Please do not open public GitHub issues for security flaws.

Include your DSAF version (`dsaf version`), the command executed, and the minimal input that reproduces the issue.

| Response milestone | Target timeline |
|---|---|
| Acknowledgment | Within 3 business days |
| Assessment and severity triage | Within 10 business days |
| Fix or mitigation (high severity) | Within 30 calendar days |
| Public security advisory | Published alongside the patched release |

## Scope

In scope: path handling across the command-line tool and Model Context Protocol (MCP) server, commands that write files (`fix --apply`, `setup`, `hook install`, `update`), child processes spawned by DSAF, HTML report escaping, the GitHub Action (`action.yml`), and the published npm package tarball.

Out of scope: defect findings that DSAF reports about audited target codebases, and denial-of-service behavior on inputs exceeding documented file size or nesting limits (see [Exit codes and coverage](README.md#exit-codes-and-coverage)).

## Local execution and network behavior

Static audits read local repository files only and send nothing over the network. Generated reports write solely to stdout or explicit output paths. A small number of user-configured files write outside the repository, including the update-check cache in `~/.dsaf/` and agent skill or Model Context Protocol configurations installed by `dsaf setup`.

Without a user-supplied URL, DSAF makes two kinds of outbound network request: checking the latest package version on the npm registry, and, during `dsaf update`, checking with `git ls-remote` that a DSAF release tag exists on GitHub. Setting `DSAF_NO_UPDATE_CHECK=1` suppresses update notices, and `DSAF_OFFLINE=1` disables both requests across every command. Browser verification launches local browsers via Playwright only when installed and navigates solely to supplied targets.

The MCP server accepts only paths inside its workspace roots: `DSAF_MCP_ROOTS` when set, else the roots the client lists, else the directory it was started in. Every path a tool call names is compared with symlinks resolved, and a path outside is refused. Started in the home directory or `/` without roots, it allows only git repositories below the home directory that are not under a hidden directory. See [Workspace roots](docs/ai-agents.md#workspace-roots-which-paths-a-tool-call-may-name). A way around this limit is in scope for a report.

See [Network and Privacy](docs/network-and-privacy.md) for every request and external file path.
