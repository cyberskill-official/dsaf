Scanner bug, same cause as rsc-barrel-use-client/known-bugs: source files are filtered by ABSOLUTE path, so a repository
below a directory named tests/ (this one) is never searched for optional-peer imports. Copied elsewhere this repo is
invalid/direct-import-in-entry.
