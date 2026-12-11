# DSAF — Design System Audit Framework (Claude Plugin)

DSAF (Design System Audit Framework) audits design systems, design tokens, component adoption, accessibility, keyboard focus visibility, dark-mode contrast, layout resilience, and visual craft across web front ends.

## What Is Included

- **Agent Skill (`dsaf`)**: Guided, evidence-first workflow covering Step 0 read-only reconnaissance, Design System Mode (`Mode S`), Conformance Mode (`Mode C`), and Product Mode (`Mode P`), paired with deterministic Node.js analyzers and optional Playwright runtime verification.
- **Model Context Protocol (MCP) Server (`dsaf`)**: Bundled 16-tool stdio Model Context Protocol server (`dsaf_recon`, `dsaf_tokens`, `dsaf_adoption`, `dsaf_figma_diff`, `dsaf_audit`, `dsaf_fix_preview`, `dsaf_inspect`, `dsaf_doctor`, and more) launched via `node` using `${CLAUDE_PLUGIN_ROOT}`.

## Requirements & Setup

- **Claude Code command-line interface**: `claude plugin install dsaf --marketplace cyberskill-official/dsaf`
- **Claude.ai / Claude Desktop / Claude Team**: The `dsaf` skill works directly with zero extra setup. On local developer environments with Node.js 20 or later, the bundled stdio Model Context Protocol server runs automatically.
- **Standalone command-line interface**: See [https://dsaf.cyberskill.world/](https://dsaf.cyberskill.world/) for zero-dependency installation and CLI usage.

## Resources

- **Documentation**: https://dsaf.cyberskill.world/
- **Repository**: https://github.com/cyberskill-official/dsaf
- **License**: MIT
