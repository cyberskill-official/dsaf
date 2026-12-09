# DSAF Plugin for Claude

DSAF (Design System & Product UX/UI Audit Framework) audits web front ends for accessibility defects, keyboard focus visibility, dark-mode contrast failures, layout clipping, design token drift, and visual craft quality.

## What Is Included

- **Agent Skill (`dsaf`)**: Guided, evidence-first workflow covering Step 0 read-only recon, Mode S (Design System Core), Mode C (Conformance & Drift), and Mode P (Product UX/UI), plus deterministic Node checks and Playwright runtime verification.
- **MCP Server (`dsaf`)**: Bundled 16-tool stdio Model Context Protocol server (`dsaf_recon`, `dsaf_tokens`, `dsaf_adoption`, `dsaf_figma_diff`, `dsaf_audit`, `dsaf_fix_preview`, `dsaf_inspect`, `dsaf_doctor`, and more) launched via `node` using `${CLAUDE_PLUGIN_ROOT}`.

## Requirements & Setup

- **Claude Code CLI**: `/plugin install dsaf --marketplace cyberskill-official/dsaf`
- **Claude.ai / Desktop / Team**: The `dsaf` skill works directly with zero extra setup. On local developer environments with Node.js 20+, the bundled stdio MCP server runs automatically.
- **Standalone CLI**: Install or run anytime via `npx @cyberskill/dsaf check .` without adding dependencies.

## Resources

- **Documentation**: https://dsaf.cyberskill.world/
- **Repository**: https://github.com/cyberskill-official/dsaf
- **License**: MIT
