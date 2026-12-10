#!/usr/bin/env node
/**
 * Create a GitHub-verified signed commit (`verified: true`) from the local git
 * working tree changes using GitHub's GraphQL `createCommitOnBranch` mutation.
 *
 * Usage:
 *   node scripts/signed-commit.mjs --branch <name> --message <msg> [--base main] [--repo owner/repo] [--allow-exec-downgrade]
 *   node scripts/signed-commit.mjs --self-test
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const MAX_CHUNK_FILES = 80;
const MAX_CHUNK_BASE64_BYTES = 12 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 40 * 1024 * 1024;

function encodeBranchPath(branch) {
  return String(branch)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

/**
 * Parse `git status --porcelain=v1 -z -uall` output into sorted addition/deletion path lists.
 */
export function parsePorcelainZ(buf) {
  const tokens = Buffer.isBuffer(buf) ? buf.toString("utf8").split("\0") : String(buf).split("\0");
  const additions = new Set();
  const deletions = new Set();

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    if (entry.length < 4 || entry[2] !== " ") {
      throw new Error(`Unexpected git status entry format: ${JSON.stringify(entry)}`);
    }
    const x = entry[0];
    const y = entry[1];
    const path1 = entry.slice(3);

    if (x === "R" || y === "R") {
      const oldPath = tokens[++i];
      if (!oldPath) throw new Error(`Missing source path for rename entry: ${entry}`);
      if (oldPath !== path1) {
        deletions.add(oldPath);
        additions.delete(oldPath);
      }
      if (y === "D") {
        deletions.add(path1);
        additions.delete(path1);
      } else {
        additions.add(path1);
        deletions.delete(path1);
      }
    } else if (x === "C" || y === "C") {
      const _origPath = tokens[++i];
      additions.add(path1);
      deletions.delete(path1);
    } else if (x === "D" || y === "D") {
      deletions.add(path1);
      additions.delete(path1);
    } else {
      additions.add(path1);
      deletions.delete(path1);
    }
  }

  return {
    additions: [...additions].sort(),
    deletions: [...deletions].sort(),
  };
}

/**
 * Split file additions and deletions into GraphQL-safe commit batches.
 */
export function chunkFileChanges(additions, deletions, maxFiles = MAX_CHUNK_FILES, maxBase64Bytes = MAX_CHUNK_BASE64_BYTES) {
  const chunks = [];
  let curAdd = [];
  let curDel = [];
  let curBytes = 0;

  const flush = () => {
    if (curAdd.length > 0 || curDel.length > 0) {
      chunks.push({ additions: curAdd, deletions: curDel });
      curAdd = [];
      curDel = [];
      curBytes = 0;
    }
  };

  for (const del of deletions) {
    if (curAdd.length + curDel.length >= maxFiles) flush();
    curDel.push(del);
  }

  for (const add of additions) {
    const b64Len = add.contents.length;
    const count = curAdd.length + curDel.length;
    if (count >= maxFiles || (count > 0 && curBytes + b64Len > maxBase64Bytes)) {
      flush();
    }
    curAdd.push(add);
    curBytes += b64Len;
  }

  flush();
  return chunks;
}

function getTrackedModes(repoRoot) {
  const raw = execFileSync("git", ["ls-files", "-s", "-z"], { cwd: repoRoot });
  const modes = new Map();
  for (const line of raw.toString("utf8").split("\0")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const mode = line.slice(0, line.indexOf(" "));
    const path = line.slice(tab + 1);
    modes.set(path, mode);
  }
  return modes;
}

function collectWorkingChanges(repoRoot, allowExecDowngrade) {
  const raw = execFileSync("git", ["status", "--porcelain=v1", "-z", "-uall"], { cwd: repoRoot });
  const parsed = parsePorcelainZ(raw);
  const trackedModes = getTrackedModes(repoRoot);

  const additions = [];
  const deletions = [];
  const execFiles = [];

  for (const rel of parsed.deletions) {
    const abs = resolve(repoRoot, rel);
    if (!existsSync(abs)) {
      deletions.push({ path: rel });
    }
  }

  for (const rel of parsed.additions) {
    const abs = resolve(repoRoot, rel);
    if (!existsSync(abs)) {
      deletions.push({ path: rel });
      continue;
    }
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlinks cannot be committed via createCommitOnBranch: ${rel}`);
    }
    if (!st.isFile()) {
      throw new Error(`Non-regular file cannot be committed: ${rel}`);
    }
    if (st.size > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`File exceeds maximum single-file limit (${MAX_SINGLE_FILE_BYTES} bytes): ${rel}`);
    }
    const isExec = trackedModes.get(rel) === "100755" || (st.mode & 0o111) !== 0;
    if (isExec) execFiles.push(rel);
    const buf = readFileSync(abs);
    additions.push({ path: rel, contents: buf.toString("base64") });
  }

  if (execFiles.length > 0 && !allowExecDowngrade) {
    throw new Error(
      `Refusing to commit executable (100755) file(s) via GraphQL createCommitOnBranch because it strips +x mode: ${execFiles.join(", ")}. Pass --allow-exec-downgrade if intentional.`
    );
  }

  const addSet = new Set(additions.map((a) => a.path));
  const cleanDeletions = deletions.filter((d) => !addSet.has(d.path));
  return { additions, deletions: cleanDeletions };
}

async function ghRest(method, path, token, body = null) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "cyberskill-signed-commit/1",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, json, text };
}

async function ghGraphql(query, variables, token) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "cyberskill-signed-commit/1",
    },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`GitHub GraphQL returned invalid JSON (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  if (!res.ok || (Array.isArray(json?.errors) && json.errors.length > 0)) {
    const errMsg = Array.isArray(json?.errors)
      ? json.errors.map((e) => e.message).join("; ")
      : text.slice(0, 300);
    throw new Error(`GitHub GraphQL error (HTTP ${res.status}): ${errMsg}`);
  }
  return json.data;
}

function splitMessage(rawMsg) {
  const normalized = String(rawMsg || "").replace(/\r\n/g, "\n").trim();
  const sep = normalized.indexOf("\n\n");
  if (sep === -1) {
    const firstNl = normalized.indexOf("\n");
    if (firstNl === -1) return { headline: normalized, body: "" };
    return { headline: normalized.slice(0, firstNl).trim(), body: normalized.slice(firstNl + 1).trim() };
  }
  return { headline: normalized.slice(0, sep).trim(), body: normalized.slice(sep + 2).trim() };
}

function inferRepoFromOrigin(repoRoot) {
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

async function runCreateSignedCommit(opts) {
  const token = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "").trim();
  if (!token) {
    throw new Error("Missing GH_TOKEN or GITHUB_TOKEN environment variable.");
  }
  const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const repo = opts.repo || process.env.GITHUB_REPOSITORY || inferRepoFromOrigin(repoRoot);
  if (!repo || !/^[^/]+\/[^/]+$/.test(repo)) {
    throw new Error(`Invalid or missing --repo '<owner>/<repo>' (got '${repo}').`);
  }

  const { additions, deletions } = collectWorkingChanges(repoRoot, opts.allowExecDowngrade);
  if (additions.length === 0 && deletions.length === 0) {
    console.log("No working tree changes to commit.");
    return;
  }

  const baseEncoded = encodeBranchPath(opts.base);
  const branchEncoded = encodeBranchPath(opts.branch);

  const baseRef = await ghRest("GET", `/repos/${repo}/git/ref/heads/${baseEncoded}`, token);
  if (!baseRef.ok || !baseRef.json?.object?.sha) {
    throw new Error(`Failed to resolve base branch 'heads/${opts.base}' in ${repo} (HTTP ${baseRef.status}): ${baseRef.text.slice(0, 200)}`);
  }
  let headOid = baseRef.json.object.sha;

  const existingRef = await ghRest("GET", `/repos/${repo}/git/ref/heads/${branchEncoded}`, token);
  if (existingRef.ok) {
    const updated = await ghRest("PATCH", `/repos/${repo}/git/refs/heads/${branchEncoded}`, token, {
      sha: headOid,
      force: true,
    });
    if (!updated.ok) {
      throw new Error(`Failed to reset branch '${opts.branch}' to ${headOid.slice(0, 7)} (HTTP ${updated.status}): ${updated.text.slice(0, 200)}`);
    }
  } else if (existingRef.status === 404) {
    const created = await ghRest("POST", `/repos/${repo}/git/refs`, token, {
      ref: `refs/heads/${opts.branch}`,
      sha: headOid,
    });
    if (!created.ok) {
      throw new Error(`Failed to create branch '${opts.branch}' at ${headOid.slice(0, 7)} (HTTP ${created.status}): ${created.text.slice(0, 200)}`);
    }
  } else {
    throw new Error(`Failed to inspect branch '${opts.branch}' (HTTP ${existingRef.status}): ${existingRef.text.slice(0, 200)}`);
  }

  const chunks = chunkFileChanges(additions, deletions);
  const msgParts = splitMessage(opts.message);
  const mutation = `
    mutation($input: CreateCommitOnBranchInput!) {
      createCommitOnBranch(input: $input) {
        commit {
          oid
          url
          signature {
            isValid
            state
          }
        }
      }
    }
  `;

  let lastCommit = null;
  for (let idx = 0; idx < chunks.length; idx++) {
    const chunk = chunks[idx];
    const headline = chunks.length > 1 ? `${msgParts.headline} (part ${idx + 1}/${chunks.length})` : msgParts.headline;
    const messageInput = msgParts.body && idx === 0 ? { headline, body: msgParts.body } : { headline };
    const fileChanges = {};
    if (chunk.additions.length > 0) fileChanges.additions = chunk.additions;
    if (chunk.deletions.length > 0) fileChanges.deletions = chunk.deletions;

    const data = await ghGraphql(
      mutation,
      {
        input: {
          branch: {
            repositoryNameWithOwner: repo,
            branchName: opts.branch,
          },
          expectedHeadOid: headOid,
          message: messageInput,
          fileChanges,
        },
      },
      token
    );

    const commit = data?.createCommitOnBranch?.commit;
    if (!commit?.oid) {
      throw new Error(`createCommitOnBranch returned no commit OID for chunk ${idx + 1}/${chunks.length}.`);
    }
    headOid = commit.oid;
    lastCommit = commit;
  }

  const verified = Boolean(lastCommit?.signature?.isValid);
  console.log(
    `SIGNED_COMMIT ${lastCommit.oid} branch=${opts.branch} chunks=${chunks.length} files=${additions.length + deletions.length} verified=${verified} state=${lastCommit?.signature?.state || "unknown"}`
  );
}

function runSelfTest() {
  const sampleZ = Buffer.from(
    [
      " M a.txt",
      "A  dir/with spaces.json",
      "R  new dir/moved name.md",
      "old dir/old name.md",
      "D  removed.txt",
      "?? untracked/added.txt",
      "C  copied.txt",
      "source.txt",
      "",
    ].join("\0"),
    "utf8"
  );

  const parsed = parsePorcelainZ(sampleZ);
  assert.deepEqual(parsed.additions, [
    "a.txt",
    "copied.txt",
    "dir/with spaces.json",
    "new dir/moved name.md",
    "untracked/added.txt",
  ]);
  assert.deepEqual(parsed.deletions, ["old dir/old name.md", "removed.txt"]);

  const manyAdds = Array.from({ length: 85 }, (_, i) => ({
    path: `f-${i}.txt`,
    contents: Buffer.from("hello").toString("base64"),
  }));
  const byCount = chunkFileChanges(manyAdds, [{ path: "del.txt" }], 80, 12 * 1024 * 1024);
  assert.equal(byCount.length, 2);
  assert.equal(byCount[0].deletions.length, 1);
  assert.equal(byCount[0].additions.length, 79);
  assert.equal(byCount[1].additions.length, 6);

  const bigAdds = [
    { path: "a.bin", contents: "A".repeat(700) },
    { path: "b.bin", contents: "B".repeat(700) },
    { path: "c.bin", contents: "C".repeat(250) },
  ];
  const bySize = chunkFileChanges(bigAdds, [], 80, 1000);
  assert.equal(bySize.length, 2);
  assert.deepEqual(bySize[0].additions.map((x) => x.path), ["a.bin"]);
  assert.deepEqual(bySize[1].additions.map((x) => x.path), ["b.bin", "c.bin"]);

  assert.deepEqual(splitMessage("chore(release): v1.0.0\n\nBody text"), {
    headline: "chore(release): v1.0.0",
    body: "Body text",
  });

  console.log("SIGNED_COMMIT_SELF_TEST_OK");
}

async function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        branch: { type: "string", default: "" },
        base: { type: "string", default: "main" },
        message: { type: "string", default: "" },
        repo: { type: "string", default: "" },
        "allow-exec-downgrade": { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }

  if (values.help) {
    console.log(
      "Usage: node scripts/signed-commit.mjs --branch <name> --message <msg> [--base main] [--repo owner/repo] [--allow-exec-downgrade] [--self-test]"
    );
    process.exit(0);
  }
  if (positionals.length > 0) {
    console.error(`ERROR: unexpected positional argument '${positionals[0]}'.`);
    process.exit(2);
  }
  if (values["self-test"]) {
    runSelfTest();
    process.exit(0);
  }
  if (!values.branch.trim() || !values.message.trim()) {
    console.error("ERROR: --branch and --message are required unless --self-test is passed.");
    process.exit(2);
  }

  await runCreateSignedCommit({
    branch: values.branch.trim(),
    base: values.base.trim() || "main",
    message: values.message,
    repo: values.repo.trim(),
    allowExecDowngrade: values["allow-exec-downgrade"],
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
