/**
 * The DSAF version, once, for every script under skill/scripts.
 * The skill folder is installed on its own (without package.json), so the version lives here as a literal.
 * This module has no imports and does nothing else, so loading it costs nothing.
 * scripts/bump-version.mjs rewrites the literal on release, and its --check fails if any *_VERSION constant in
 * skill/scripts is not this value.
 */
export const DSAF_VERSION = "2026.12.10";
