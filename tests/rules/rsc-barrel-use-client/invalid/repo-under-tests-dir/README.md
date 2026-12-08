Scanner bug (audit-adoption.mjs, auditModeSEngineeringDiscipline): TEST_OR_FIXTURE_RE is tested against the ABSOLUTE path of
every source file, so a repository that lives below a directory named tests/, fixtures/, vendor/, e2e/ ... has no source
files and this rule cannot fire. This case runs in place (below tests/); the same repo copied elsewhere is invalid/two-reexports.
