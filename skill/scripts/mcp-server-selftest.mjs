import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, parse } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildHostileGitFixtures } from "./ci-report-selftest.mjs";
import { createSections } from "./sections-selftest.mjs";
import { budgetMs } from "./timing-budget-selftest.mjs";

// These name the real directories of the clients: the tests write only below a home of their own.
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;

export async function runMcpSelfTest({
  canonPathSimple,
  clientRootDirs,
  createFrameReader,
  createMcpDispatcher,
  createToolWorkerRunner,
  mcpCallTimeoutMs,
  formatMcpResponse,
  installMcpConfig,
  isDisallowedInspectHost,
  isStableInstallPath,
  sanitizeInspectErr,
  MAX_FRAME_BYTES,
  MCP_SERVER_VERSION,
  resolveMcpRoots,
  resolveMcpTargets,
  shapeMcpResult,
  TOOL_DEFINITIONS,
  writeStdout,
}) {
  const mcpServerFile = join(dirname(fileURLToPath(import.meta.url)), "mcp-server.mjs");
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-mcp-test-"));
  process.once("exit", () => rmSync(scratch, { recursive: true, force: true }));
  // Sections: every one runs even after a failure, and `--filter <id>` runs a part (sections-selftest.mjs).
  const { section, finish } = createSections();
  mkdirSync(join(scratch, "src"), { recursive: true });
  writeFileSync(join(scratch, "src/tokens.css"), ":root { --bg: #FFFDF8; --ink: #45210E; }\n.card { background: var(--bg); color: var(--ink); }\n", "utf8");
  writeFileSync(join(scratch, "src/App.tsx"), "export function App() { return <button type=\"button\">Save</button>; }\n", "utf8");
  const runtimeJson = join(scratch, "runtime.json");
  writeFileSync(
    runtimeJson,
    JSON.stringify({
      schema: "dsaf-runtime/2",
      allPassed: true,
      files: [{ file: "index.html", computedVars: { "--bg": "#FFFDF8", "--ink": "#45210E" }, checks: [] }],
    })
  );

  // The suites below aim tools at temp directories all over the machine: the workspace-root check is off for this
  // dispatcher and has its own assertions (R14-agent-1).
  const dispatch = createMcpDispatcher({ roots: null });
  await section("framing", async () => {
    const responses = [];
    let readerQueue = Promise.resolve();
    const reader = createFrameReader((msg, mode) => {
      readerQueue = readerQueue.then(async () => {
        const out = await dispatch(msg);
        if (out) responses.push(formatMcpResponse(out, mode));
      });
    });

    // 1. Test Content-Length framing (initialize + notification)
    const initReq = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const notifReq = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    reader(`Content-Length: ${Buffer.byteLength(initReq)}\r\n\r\n${initReq}Content-Length: ${Buffer.byteLength(notifReq)}\r\n\r\n${notifReq}`);
    await readerQueue;
    assert.equal(responses.length, 1);
    assert.match(responses[0], /^Content-Length: \d+\r\n\r\n/);
    const initParsed = JSON.parse(responses[0].split("\r\n\r\n")[1]);
    assert.equal(initParsed.result.serverInfo.name, "dsaf");
    assert.equal(initParsed.result.serverInfo.version, MCP_SERVER_VERSION);

    // 2. Test NDJSON framing (tools/list + tool calls + unknown method)
    responses.length = 0;
    reader(
      [
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "dsaf_recon", arguments: { target: scratch } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "dsaf_tokens", arguments: { target: join(scratch, "src") } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "dsaf_hook_check", arguments: { target: join(scratch, "src"), tier: "all" } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "dsaf_doctor", arguments: { target: scratch, offline: true } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "dsaf_figma_diff", arguments: { tokens: join(scratch, "src"), runtime: runtimeJson } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "dsaf_fix_preview", arguments: { target: join(scratch, "src") } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "dsaf_personas", arguments: { target: scratch, depth: "deep" } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 10, method: "unknown/method" }),
      ].join("\n") + "\n"
    );
    await readerQueue;

    assert.equal(responses.length, 9);
    const listRes = JSON.parse(responses[0]);
    assert.equal(listRes.result.tools.length, 16);

    const reconRes = JSON.parse(JSON.parse(responses[1]).result.content[0].text);
    assert.ok(["S", "C", "P"].includes(reconRes.recommendedMode));

    const tokRes = JSON.parse(JSON.parse(responses[2]).result.content[0].text);
    assert.equal(tokRes.drift.hardcodedColorHits, 0);

    const hookRes = JSON.parse(JSON.parse(responses[3]).result.content[0].text);
    assert.equal(hookRes.counts.floor, 0);

    const docRes = JSON.parse(JSON.parse(responses[4]).result.content[0].text);
    assert.equal(docRes.version, MCP_SERVER_VERSION);

    const diffRes = JSON.parse(JSON.parse(responses[5]).result.content[0].text);
    assert.equal(diffRes.triangulationStatus, "2-vertex (Defined <-> Shipped)");
    assert.equal(diffRes.summary.matchedCount, 2);

    const fixRes = JSON.parse(JSON.parse(responses[6]).result.content[0].text);
    assert.equal(fixRes.dryRun, true);
    assert.equal(fixRes.beforeFloor, 0);

    const persRes = JSON.parse(JSON.parse(responses[7]).result.content[0].text);
    assert.equal(persRes.schema, "dsaf-personas/1");
    assert.equal(persRes.uncapped, true);
    assert.ok(persRes.personaCount >= 6);

    const unknownRes = JSON.parse(responses[8]);
    assert.equal(unknownRes.error.code, -32601);

    // 2b. Test dsaf_audit + multi-header split multibyte UTF-8 frame + parse error isolation
    responses.length = 0;
    const frameErrors = [];
    let utfQueue = Promise.resolve();
    const utfReader = createFrameReader(
      (msg, mode) => {
        utfQueue = utfQueue.then(async () => {
          const out = await dispatch(msg);
          if (out) responses.push(formatMcpResponse(out, mode));
        });
      },
      (err) => frameErrors.push(err.message)
    );
    const auditReq = JSON.stringify({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "dsaf_audit", arguments: { target: scratch } },
    });
    const framed = Buffer.from(
      `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(auditReq)}\r\n\r\n${auditReq}`,
      "utf8"
    );
    utfReader(framed.subarray(0, 42));
    utfReader(framed.subarray(42));
    await utfQueue;
    assert.equal(responses.length, 1);
    const auditRes = JSON.parse(JSON.parse(responses[0].split("\r\n\r\n")[1]).result.content[0].text);
    assert.equal(auditRes.schema, "dsaf-audit/1");
    assert.equal(auditRes.engine_version, MCP_SERVER_VERSION);

    // R-33: Authentic mid-sequence split multibyte UTF-8 Content-Length frame
    const mbReq = JSON.stringify({
      jsonrpc: "2.0",
      id: 120,
      method: "tools/call",
      params: { name: "dsaf_classify_diff", arguments: { diffText: "/* café 🚀 */\n" } },
    });
    const mbFramed = Buffer.from(
      `Content-Length: ${Buffer.byteLength(mbReq, "utf8")}\r\n\r\n${mbReq}`,
      "utf8"
    );
    const rocketIdx = mbFramed.indexOf(Buffer.from("🚀", "utf8"));
    assert.ok(rocketIdx > 0);
    utfReader(mbFramed.subarray(0, rocketIdx + 2));
    utfReader(mbFramed.subarray(rocketIdx + 2));
    await utfQueue;
    assert.equal(responses.length, 2, "R-33: mid-codepoint split UTF-8 frame must parse cleanly");
    const mbParsed = JSON.parse(responses[1].split("\r\n\r\n")[1]);
    assert.equal(mbParsed.id, 120);
    assert.equal(mbParsed.result.isError, false);

    utfReader("{broken-json}\n" + JSON.stringify({ jsonrpc: "2.0", id: 13, method: "ping" }) + "\n");
    await utfQueue;
    assert.equal(frameErrors.length, 1, "Malformed line must report error without breaking subsequent frame");
    assert.equal(responses.length, 3);
  });

  await section("install+codex", async () => {
    // 3. Test installMcpConfig merge, default exact-version pin vs --track-latest & dry-run
    const existingCfg = join(scratch, ".mcp.json");
    writeFileSync(existingCfg, JSON.stringify({ mcpServers: { other: { command: "echo" } }, unrelated: true }, null, 2));
    const dryMcp = installMcpConfig({ agent: "cursor", scope: "project", cwd: scratch, dryRun: true });
    assert.equal(dryMcp[0].dryRun, true);
    assert.equal(existsSync(join(scratch, ".cursor/mcp.json")), false);
    const written = installMcpConfig({ agent: "all", scope: "project", cwd: scratch });
    assert.equal(written.length, 4);
    const parsedClaude = JSON.parse(readFileSync(existingCfg, "utf8"));
    assert.equal(parsedClaude.unrelated, true);
    assert.equal(parsedClaude.mcpServers.other.command, "echo");
    assert.deepEqual(parsedClaude.mcpServers.dsaf, { command: "npx", args: ["-y", `@cyberskill/dsaf@${MCP_SERVER_VERSION}`, "mcp"] });
    installMcpConfig({ agent: "claude", scope: "project", cwd: scratch, trackLatest: true });
    assert.deepEqual(JSON.parse(readFileSync(existingCfg, "utf8")).mcpServers.dsaf, { command: "npx", args: ["-y", "@cyberskill/dsaf@latest", "mcp"] });
    assert.throws(() => installMcpConfig({ agent: "claude", scope: "project", cwd: scratch, trackLatest: true, pin: true, dryRun: true }), /Cannot combine --track-latest/);
    const usStable = join(scratch, "us-inst/node_modules/@cyberskill/dsaf/bin/dsaf.mjs");
    const usNpx = join(scratch, "_npx/abc123/node_modules/@cyberskill/dsaf/bin/dsaf.mjs");
    for (const b of [usStable, usNpx]) {
      mkdirSync(dirname(b), { recursive: true });
      writeFileSync(b, "");
    }
    const usNoTmp = [join(scratch, "not-the-temp-dir")];
    assert.equal(isStableInstallPath(usStable, usNoTmp), true);
    assert.equal(isStableInstallPath(usNpx, usNoTmp), false, "a path under an _npx cache is not a stable install");
    assert.equal(isStableInstallPath(usStable), false, "a path under the OS temp dir is not a stable install");
    assert.equal(isStableInstallPath(join(scratch, "us-missing/bin/dsaf.mjs"), usNoTmp), false);
    const usHome = join(scratch, "us-home");
    mkdirSync(usHome, { recursive: true });
    const usRead = () => JSON.parse(readFileSync(join(usHome, ".claude.json"), "utf8")).mcpServers.dsaf;
    const usDry = installMcpConfig({ agent: "claude", scope: "user", home: usHome, dsafBin: usNpx, tmpRoots: usNoTmp, dryRun: true });
    assert.equal(usDry[0].launch, "npx-prefix");
    assert.equal(existsSync(join(usHome, ".claude.json")) || existsSync(join(usHome, ".dsaf")), false);
    const usPath = installMcpConfig({ agent: "claude", scope: "user", home: usHome, dsafBin: usStable, tmpRoots: usNoTmp });
    assert.deepEqual(usRead(), { command: "node", args: [usStable, "mcp"] });
    assert.equal(usPath[0].launch, "path");
    assert.equal(existsSync(join(usHome, ".dsaf")), false);
    for (const [bin, roots] of [[usNpx, usNoTmp], [usStable, undefined]]) {
      installMcpConfig({ agent: "claude", scope: "user", home: usHome, dsafBin: bin, tmpRoots: roots });
      assert.deepEqual(usRead(), { command: "npx", args: ["--prefix", join(usHome, ".dsaf", "npx"), "-y", `@cyberskill/dsaf@${MCP_SERVER_VERSION}`, "mcp"] });
      assert.ok(statSync(join(usHome, ".dsaf/npx")).isDirectory());
    }
    installMcpConfig({ agent: "claude", scope: "user", home: usHome, trackLatest: true, dsafBin: usStable, tmpRoots: usNoTmp });
    assert.deepEqual(usRead(), { command: "npx", args: ["-y", "@cyberskill/dsaf@latest", "mcp"] });
    assert.equal(installMcpConfig({ agent: "claude", scope: "project", cwd: scratch, dsafBin: usStable, tmpRoots: usNoTmp })[0].launch, undefined);
    assert.deepEqual(JSON.parse(readFileSync(existingCfg, "utf8")).mcpServers.dsaf, { command: "npx", args: ["-y", `@cyberskill/dsaf@${MCP_SERVER_VERSION}`, "mcp"] });
    installMcpConfig({ agent: "claude", scope: "project", cwd: scratch, pin: true });
    assert.deepEqual(
      JSON.parse(readFileSync(existingCfg, "utf8")).mcpServers.dsaf,
      { command: "npx", args: ["-y", `@cyberskill/dsaf@${MCP_SERVER_VERSION}`, "mcp"] }
    );

    // 3b. Codex: [mcp_servers.dsaf] in config.toml (user ~/.codex/config.toml, project .codex/config.toml).
    {
      const { tomlString, tomlStringArray, readMcpServerEntry, upsertMcpServerEntry, CodexTomlError, findStaleMcpConfigs } = await import("./mcp-server.mjs");
      // String escaping: Windows paths, quotes, control characters, non-ASCII kept as is.
      assert.equal(tomlString("C:\\Tools\\Dev \"Q\"\\dsaf\\bin\\dsaf.mjs"), '"C:\\\\Tools\\\\Dev \\"Q\\"\\\\dsaf\\\\bin\\\\dsaf.mjs"');
      assert.equal(tomlString("a\tb\nc\u0001\u007fé"), '"a\\tb\\nc\\u0001\\u007Fé"');
      assert.equal(tomlStringArray(["-y", "x"]), '["-y", "x"]');
      const winEntry = { command: "node", args: ["C:\\Program Files\\nodejs\\node_modules\\@cyberskill\\dsaf\\bin\\dsaf.mjs", "mcp"] };
      assert.deepEqual(readMcpServerEntry(upsertMcpServerEntry("", winEntry).text), winEntry, "Windows path must round-trip through TOML");

      const cxHome = join(scratch, "cx-home");
      mkdirSync(cxHome, { recursive: true });
      const cxToml = join(cxHome, ".codex", "config.toml");
      // Fresh file.
      const fresh = installMcpConfig({ agent: "codex", scope: "user", home: cxHome, dsafBin: usStable, tmpRoots: usNoTmp });
      assert.equal(fresh[0].path, cxToml);
      assert.equal(fresh[0].format, "toml");
      assert.equal(fresh[0].unchanged, false);
      assert.equal(readFileSync(cxToml, "utf8"), `[mcp_servers.dsaf]\ncommand = "node"\nargs = [${tomlString(usStable)}, "mcp"]\n`);
      assert.equal(existsSync(join(cxHome, ".codex", "mcp.json")), false, "Codex must no longer get an mcp.json");
      // Idempotent.
      const before = readFileSync(cxToml, "utf8");
      assert.equal(installMcpConfig({ agent: "codex", scope: "user", home: cxHome, dsafBin: usStable, tmpRoots: usNoTmp })[0].unchanged, true);
      assert.equal(readFileSync(cxToml, "utf8"), before);
      assert.equal(installMcpConfig({ agent: "codex", scope: "user", home: cxHome, dsafBin: usStable, tmpRoots: usNoTmp, dryRun: true })[0].unchanged, true);

      // Existing file with other tables, comments and a look-alike header inside a multi-line string: kept byte for byte.
      const cxProj = join(scratch, "cx-proj");
      mkdirSync(join(cxProj, ".codex"), { recursive: true });
      const projToml = join(cxProj, ".codex", "config.toml");
      const other =
        '# Codex settings\nmodel = "gpt-5" # inline comment\napproval_policy = "on-request"\n\n[mcp_servers.github]\ncommand = "gh"\nargs = [\n  "mcp", # comment in array\n  "--stdio",\n]\n\n[mcp_servers.github.env]\nTOKEN = \'literal\\path\'\n\n[profiles.fast]\nnote = """\n[mcp_servers.dsaf]\ncommand = "not a table"\n"""\nwhen = 1979-05-27 07:32:00Z\n\n[[skills.config]]\npath = "x"\n';
      writeFileSync(projToml, other);
      installMcpConfig({ agent: "codex", scope: "project", cwd: cxProj });
      const block = `[mcp_servers.dsaf]\ncommand = "npx"\nargs = ["-y", "@cyberskill/dsaf@${MCP_SERVER_VERSION}", "mcp"]\n`;
      assert.equal(readFileSync(projToml, "utf8"), `${other}\n${block}`, "other tables and comments must be preserved byte for byte");
      // CRLF files stay CRLF; a file without a final newline gets one before the new table.
      writeFileSync(projToml, "a = 1\r\n[t]\r\nb = 2");
      installMcpConfig({ agent: "codex", scope: "project", cwd: cxProj });
      assert.equal(readFileSync(projToml, "utf8"), `a = 1\r\n[t]\r\nb = 2\r\n\r\n${block.replace(/\n/g, "\r\n")}`);

      // Existing dsaf table: only the command / args values change; comments, other keys, env sub-table stay.
      const existingDsaf =
        '[mcp_servers.dsaf]\n# pinned by hand\ncommand = "npx" # launcher\nargs = [\n  "-y",\n  "@cyberskill/dsaf@2026.1.1",\n  "mcp",\n]\nenabled = true\nstartup_timeout_sec = 30\n\n[mcp_servers.dsaf.env]\nDSAF_NO_UPDATE_CHECK = "1"\n\n[other]\nx = 1\n';
      writeFileSync(projToml, existingDsaf);
      const upd = installMcpConfig({ agent: "codex", scope: "project", cwd: cxProj });
      assert.equal(upd[0].unchanged, false);
      assert.equal(
        readFileSync(projToml, "utf8"),
        existingDsaf.replace('[\n  "-y",\n  "@cyberskill/dsaf@2026.1.1",\n  "mcp",\n]', `["-y", "@cyberskill/dsaf@${MCP_SERVER_VERSION}", "mcp"]`)
      );
      // A table with no command / args gets them right below its header; a table defined only through a sub-table gets one.
      assert.equal(upsertMcpServerEntry("[mcp_servers.dsaf]\nenabled = false\n", { command: "c", args: [] }).text, '[mcp_servers.dsaf]\ncommand = "c"\nargs = []\nenabled = false\n');
      assert.equal(
        upsertMcpServerEntry('x = 1\n\n[mcp_servers.dsaf.env]\nA = "b"\n', { command: "c", args: ["d"] }).text,
        'x = 1\n\n[mcp_servers.dsaf]\ncommand = "c"\nargs = ["d"]\n\n[mcp_servers.dsaf.env]\nA = "b"\n'
      );
      assert.equal(upsertMcpServerEntry('[mcp_servers."dsaf"]\ncommand = "old"\nargs = []\n', { command: "c", args: [] }).text, '[mcp_servers."dsaf"]\ncommand = "c"\nargs = []\n');

      // Refusals: forms DSAF cannot rewrite safely. The file stays as it was and the error says what to do.
      const refusals = [
        ['mcp_servers = { dsaf = { command = "npx" } }\n', /inline table or value/],
        ['mcp_servers = { github = { command = "gh" } }\n', /inline table or value/],
        ['mcp_servers.dsaf.command = "npx"\n', /dotted keys or an inline table/],
        ['[mcp_servers]\ndsaf = { command = "npx", args = [] }\n', /dotted keys or an inline table/],
        ['[mcp_servers]\ndsaf.command = "npx"\n', /dotted keys or an inline table/],
        ['[[mcp_servers]]\nname = "dsaf"\n', /array of tables/],
        ['[mcp_servers.dsaf]\ncommand = "a"\n[mcp_servers.dsaf]\ncommand = "b"\n', /more than once/],
        ['[mcp_servers.dsaf]\ncommand.x = "a"\n', /dotted keys/],
        ['[mcp_servers.dsaf\ncommand = "a"\n', /cannot read the file as TOML/],
        ['key = "unterminated\n', /cannot read the file as TOML/],
      ];
      for (const [text, re] of refusals) {
        assert.throws(() => upsertMcpServerEntry(text, { command: "c", args: [] }), (err) => err instanceof CodexTomlError && re.test(err.message), text);
        writeFileSync(projToml, text);
        assert.throws(() => installMcpConfig({ agent: "codex", scope: "project", cwd: cxProj }), /Refusing to edit[\s\S]*\[mcp_servers\.dsaf\]\ncommand = "npx"/, text);
        assert.equal(readFileSync(projToml, "utf8"), text, `refused file must be left as it was: ${text}`);
      }
      // R14-agent-70: the table to add by hand can be copied, and nothing from the file or its path starts a line or reaches the terminal.
      const askTable = (script, more, cwd = cxProj) => spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...more], { cwd, encoding: "utf8", env: { ...process.env, DSAF_OFFLINE: "1" } });
      const oddProj = join(cxProj, process.platform === "win32" ? "odd" : "odd\u001b[2J");
      mkdirSync(join(oddProj, ".codex"), { recursive: true });
      writeFileSync(join(oddProj, ".codex/config.toml"), 'mcp_servers = {}\n');
      for (const [script, ...more] of [["./mcp-server.mjs", "install", "--agent", "codex", "--scope", "project"], ["./setup.mjs", "--agent", "codex", "--scope", "project", "--no-skill"]]) {
        const { status, stderr } = askTable(script, more, oddProj);
        assert.equal(status, 2, stderr);
        assert.match(stderr, /^ERROR: Refusing to edit .*then re-run:$/m, `R14-agent-70: ${script}`);
        assert.doesNotMatch(stderr, /\u001b|\\x0a/, `R14-agent-70: ${script}`);
        const added = stderr.slice(stderr.indexOf("\n[mcp_servers.dsaf]\n") + 1);
        assert.equal(upsertMcpServerEntry(added, { command: "npx", args: JSON.parse(/^args = (.*)$/m.exec(added)[1]) }, "dsaf").changed, false, `R14-agent-70: ${script}: ${added}`);
        assert.doesNotMatch(askTable(script, [...more.filter((arg) => arg === "install"), "--agent", "--scope"]).stderr, /\\x0a/, `R14-agent-70: ${script}: a flag without a value`);
      }
      const { error } = JSON.parse(askTable("./mcp-server.mjs", ["install", "--agent", "codex", "--scope", "project", "--json"], oddProj).stdout);
      assert.match(error.message, /then re-run:\n\[mcp_servers\.dsaf\]\ncommand = /, "R14-agent-70: --json");
      // [mcp_servers] as a plain table with other servers is fine: the new table goes after it.
      writeFileSync(projToml, '[mcp_servers]\n\n[mcp_servers.github]\ncommand = "gh"\n');
      installMcpConfig({ agent: "codex", scope: "project", cwd: cxProj });
      assert.equal(readFileSync(projToml, "utf8"), `[mcp_servers]\n\n[mcp_servers.github]\ncommand = "gh"\n\n${block}`);

      // Stale mcp.json entries are reported, never edited; legacy Antigravity paths too.
      const staleJson = JSON.stringify({ mcpServers: { dsaf: { command: "npx", args: ["-y", "@cyberskill/dsaf@2026.1.1", "mcp"] }, other: {} } });
      writeFileSync(join(cxProj, ".codex", "mcp.json"), staleJson);
      mkdirSync(join(cxProj, ".agent"), { recursive: true });
      writeFileSync(join(cxProj, ".agent", "mcp.json"), staleJson);
      const withStale = installMcpConfig({ agent: "codex,antigravity", scope: "project", cwd: cxProj, dryRun: true });
      assert.deepEqual(withStale.map((r) => r.stale?.[0]?.path), [join(cxProj, ".codex", "mcp.json"), join(cxProj, ".agent", "mcp.json")]);
      assert.equal(readFileSync(join(cxProj, ".codex", "mcp.json"), "utf8"), staleJson);
      assert.deepEqual(findStaleMcpConfigs({ agent: "cursor", scope: "project", cwd: cxProj }), [], "only Codex and Antigravity moved");
      writeFileSync(join(cxProj, ".agent", "mcp.json"), JSON.stringify({ mcpServers: { other: {} } }));
      assert.equal(findStaleMcpConfigs({ agent: "all", scope: "project", cwd: cxProj }).length, 1, "a legacy file without a dsaf entry is not stale");
      mkdirSync(join(cxHome, ".gemini", "antigravity"), { recursive: true });
      writeFileSync(join(cxHome, ".gemini", "antigravity", "mcp_config.json"), staleJson);
      assert.equal(findStaleMcpConfigs({ agent: "antigravity", scope: "user", home: cxHome })[0].replacement, join(cxHome, ".gemini", "config", "mcp_config.json"));

      // Documented paths per client and scope.
      assert.deepEqual(
        resolveMcpTargets({ agent: "all", scope: "user", home: cxHome }).map((t) => [t.agent, t.path, t.format]),
        [
          ["claude", join(cxHome, ".claude.json"), "json"],
          ["cursor", join(cxHome, ".cursor", "mcp.json"), "json"],
          ["codex", join(cxHome, ".codex", "config.toml"), "toml"],
          ["antigravity", join(cxHome, ".gemini", "config", "mcp_config.json"), "json"],
        ]
      );
      assert.deepEqual(
        resolveMcpTargets({ agent: "all", scope: "project", cwd: cxProj }).map((t) => t.path),
        [join(cxProj, ".mcp.json"), join(cxProj, ".cursor", "mcp.json"), join(cxProj, ".codex", "config.toml"), join(cxProj, ".agents", "mcp_config.json")]
      );
      // --dir with a .toml file writes TOML.
      const customToml = join(scratch, "custom-codex", "config.toml");
      mkdirSync(dirname(customToml), { recursive: true });
      assert.equal(installMcpConfig({ dir: customToml })[0].format, "toml");
      assert.match(readFileSync(customToml, "utf8"), /^\[mcp_servers\.dsaf\]\n/);

      if (process.platform !== "win32") {
        // Symlinked config.toml target is refused; a symlinked .codex directory leading outside the project too.
        const linkProj = join(scratch, "cx-link");
        mkdirSync(join(linkProj, ".codex"), { recursive: true });
        const outsideToml = join(scratch, "outside-config.toml");
        writeFileSync(outsideToml, "x = 1\n");
        symlinkSync(outsideToml, join(linkProj, ".codex", "config.toml"));
        assert.throws(() => installMcpConfig({ agent: "codex", scope: "project", cwd: linkProj }), /escapes repository root|symlinked MCP config target/i);
        assert.equal(readFileSync(outsideToml, "utf8"), "x = 1\n");
        // User scope has no project root to escape: the symlink check itself must refuse.
        const linkHome = join(scratch, "cx-link-home");
        mkdirSync(join(linkHome, ".codex"), { recursive: true });
        symlinkSync(outsideToml, join(linkHome, ".codex", "config.toml"));
        assert.throws(() => installMcpConfig({ agent: "codex", scope: "user", home: linkHome, dsafBin: usStable, tmpRoots: usNoTmp }), /symlinked MCP config target/i);
        assert.equal(readFileSync(outsideToml, "utf8"), "x = 1\n");
        const linkProj2 = join(scratch, "cx-link2");
        mkdirSync(linkProj2, { recursive: true });
        mkdirSync(join(scratch, "outside-codex"), { recursive: true });
        symlinkSync(join(scratch, "outside-codex"), join(linkProj2, ".codex"));
        assert.throws(() => installMcpConfig({ agent: "codex", scope: "project", cwd: linkProj2 }), /escapes/i);
        assert.equal(existsSync(join(scratch, "outside-codex", "config.toml")), false);
      }
      // No temporary files are left behind.
      assert.deepEqual(readdirSync(join(cxProj, ".codex")).filter((f) => f.endsWith(".tmp")), []);
    }
  });

  await section("r2+r3", async () => {
    // 4. Round 2 regressions
    const r2Msgs = [];
    const r2Errs = [];
    const r2Reader = createFrameReader(
      (msg, mode) => r2Msgs.push({ msg, mode }),
      (err) => r2Errs.push(err.message)
    );
    const pingBody = JSON.stringify({ jsonrpc: "2.0", id: 21, method: "ping" });
    r2Reader(`Content-Length: ${Buffer.byteLength(pingBody)}\r\n`);
    r2Reader(`\r\n${pingBody}`);
    r2Reader(JSON.stringify({ jsonrpc: "2.0", id: 22, method: "ping", note: "Content-Length: 99" }) + "\n\n");
    assert.equal(r2Errs.length, 0);
    assert.equal(r2Msgs.length, 2);
    assert.equal(r2Msgs[0].mode, "content-length");
    assert.equal(r2Msgs[1].mode, "ndjson");
    assert.equal(resolveMcpTargets({ agent: "claude,ALL", cwd: scratch }).length, 4);
    const dirTarget = join(scratch, "custom-mcp-dir");
    mkdirSync(dirTarget, { recursive: true });
    const dirWritten = installMcpConfig({ dir: dirTarget });
    assert.equal(dirWritten[0].path, join(dirTarget, "mcp.json"));

    // 5. Round 3 regressions
    assert.equal(await dispatch({ jsonrpc: "2.0", method: "tools/list" }), null, "Notification without id must return null");
    assert.equal(await dispatch({ jsonrpc: "2.0", method: "initialize" }), null);
    assert.equal((await dispatch({ jsonrpc: "2.0", id: 99, method: 123 })).error.code, -32600, "Non-string method must return -32600");
    assert.throws(() => resolveMcpTargets({ agent: "typo,all", scope: "project", cwd: scratch }), /Unknown --agent 'typo'/);

    const r3Errs = [];
    const r3Msgs = [];
    const r3Reader = createFrameReader(
      (msg, mode) => r3Msgs.push({ msg, mode }),
      (err) => r3Errs.push(err.message)
    );
    r3Reader(`Content-Length: 40garbage\r\n\r\n${pingBody}`);
    assert.equal(r3Errs.length, 1, "Malformed Content-Length suffix must trigger error");
    assert.equal(r3Msgs.length, 0);
    r3Reader("{" + "x".repeat(MAX_FRAME_BYTES + 16));
    assert.equal(r3Errs.length, 2, "Oversized unterminated NDJSON buffer must trigger error");
  });

  await section("r4", async () => {
    // 6. Round 4 regressions
    assert.equal((await dispatch({ jsonrpc: "2.0", id: 30, method: "tools/call", params: "bad" })).error.code, -32602);
    assert.equal((await dispatch({ jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "unknown_tool", arguments: {} } })).error.code, -32602);
    assert.equal((await dispatch({ jsonrpc: "2.0", id: 32, method: "tools/call", params: { name: "dsaf_recon", arguments: "invalid" } })).error.code, -32602);
    const missTargetRes = await dispatch({ jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "dsaf_recon", arguments: {} } });
    assert.equal(missTargetRes.result.isError, true, "Missing required target must fail rather than scan process.cwd()");
    assert.match(missTargetRes.result.content[0].text, /Parameter 'target' is required/);
    assert.throws(() => resolveMcpTargets({ agent: "constructor", scope: "project", cwd: scratch }), /Unknown --agent 'constructor'/);

    const atomicDir = join(scratch, "atomic-mcp");
    mkdirSync(join(atomicDir, ".cursor"), { recursive: true });
    writeFileSync(join(atomicDir, ".mcp.json"), JSON.stringify({ keep: "before" }));
    writeFileSync(join(atomicDir, ".cursor/mcp.json"), "{ invalid");
    assert.throws(() => installMcpConfig({ agent: "all", scope: "project", cwd: atomicDir }), /Existing MCP config is not valid JSON/);
    assert.deepEqual(JSON.parse(readFileSync(join(atomicDir, ".mcp.json"), "utf8")), { keep: "before" }, "Malformed target #2 must prevent partial overwrite of target #1");
  });

  await section("r5", async () => {
    // 7. Round 5 regression
    const ndMsgs = [];
    const ndErrs = [];
    const ndReader = createFrameReader(
      (msg, mode) => ndMsgs.push({ msg, mode }),
      (err) => ndErrs.push(err.message)
    );
    ndReader('{"jsonrpc":"2.0","id":40,"method":"ping"}\nfoo: bar\n{"jsonrpc":"2.0","id":41,"method":"ping"}\n');
    assert.equal(ndErrs.length, 1, "Malformed header-like line in NDJSON must emit error immediately");
    assert.deepEqual(ndMsgs.map((m) => m.msg.id), [40, 41], "Subsequent NDJSON frames after malformed colon line must parse");
  });

  await section("r6", async () => {
    // 8. Round 6 regressions
    const r6HdrMsgs = [];
    const r6HdrErrs = [];
    const r6HdrReader = createFrameReader(
      (msg, mode) => r6HdrMsgs.push({ msg, mode }),
      (err) => r6HdrErrs.push(err.message)
    );
    const p6 = JSON.stringify({ jsonrpc: "2.0", id: 50, method: "ping" });
    r6HdrReader(`X-Trace-Id: abc\r\nContent-Length: ${Buffer.byteLength(p6)}\r\n`);
    r6HdrReader(`\r\n${p6}`);
    assert.equal(r6HdrErrs.length, 0);
    assert.equal(r6HdrMsgs.length, 1);

    const r6Hdr2Msgs = [];
    const r6Hdr2Errs = [];
    const r6Hdr2Reader = createFrameReader(
      (msg, mode) => r6Hdr2Msgs.push({ msg, mode }),
      (err) => r6Hdr2Errs.push(err.message)
    );
    r6Hdr2Reader("X-Trace-Id: abc\r\n");
    r6Hdr2Reader(`Content-Length: ${Buffer.byteLength(p6)}\r\n\r\n${p6}`);
    assert.equal(r6Hdr2Errs.length, 0);
    assert.equal(r6Hdr2Msgs.length, 1);

    const r7SplitMsgs = [];
    const r7SplitErrs = [];
    const r7SplitReader = createFrameReader(
      (msg, mode) => r7SplitMsgs.push({ msg, mode }),
      (err) => r7SplitErrs.push(err.message)
    );
    const r7Full = `X-Trace-Id: abc\r\nContent-Length: ${Buffer.byteLength(p6)}\r\n\r\n${p6}`;
    r7SplitReader(r7Full.slice(0, 24));
    r7SplitReader(r7Full.slice(24));
    assert.equal(r7SplitErrs.length, 0);
    assert.equal(r7SplitMsgs.length, 1);

    const r7Bad1Errs = [];
    const r7Bad1Msgs = [];
    const r7Bad1Reader = createFrameReader(
      (msg, mode) => r7Bad1Msgs.push({ msg, mode }),
      (err) => r7Bad1Errs.push(err.message)
    );
    r7Bad1Reader('foo: bar\n{"jsonrpc":"2.0","id":41,"method":"ping"}\n');
    assert.ok(r7Bad1Errs.length >= 1);

    const r7Bad2Errs = [];
    const r7Bad2Reader = createFrameReader(
      () => {},
      (err) => r7Bad2Errs.push(err.message)
    );
    r7Bad2Reader("X-Trace-Id: abc\r\n{bad");
    assert.ok(r7Bad2Errs.length >= 1);

    const handlerErrs = [];
    const throwReader = createFrameReader(
      () => {
        throw new Error("handler boom");
      },
      (err) => handlerErrs.push(err.message)
    );
    assert.throws(() => throwReader(`${p6}\n`), /handler boom/);
    assert.equal(handlerErrs.length, 0);

    const r8Errs = [];
    const r8Msgs = [];
    const r8Reader = createFrameReader(
      (msg, mode) => r8Msgs.push({ msg, mode }),
      (err) => r8Errs.push(err.message)
    );
    const oversizedBad = Buffer.concat([Buffer.alloc(10 * 1024 * 1024 + 16, 0x78), Buffer.from(`\n${p6}\n`)]);
    r8Reader(oversizedBad);
    assert.equal(r8Errs.length, 1);
    assert.match(r8Errs[0], /exceeded 10MB limit/);
    assert.equal(r8Msgs.length, 1);
  });

  await section("r9+r11", async () => {
    // Round 9 regressions
    const r9MixMsgs = [];
    const r9MixErrs = [];
    const r9MixReader = createFrameReader(
      (msg, mode) => r9MixMsgs.push({ msg, mode }),
      (err) => r9MixErrs.push(err.message)
    );
    const pPing2 = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
    r9MixReader(`bad-garbage\n{"jsonrpc":"2.0","id":1,"method":"ping"}\nContent-Length: ${Buffer.byteLength(pPing2)}\r\n\r\n${pPing2}`);
    assert.equal(r9MixErrs.length, 1);
    assert.deepEqual(r9MixMsgs.map((x) => [x.msg.id, x.mode]), [[1, "ndjson"], [2, "content-length"]]);

    const r9StallMsgs = [];
    const r9StallErrs = [];
    const r9StallReader = createFrameReader(
      (msg, mode) => r9StallMsgs.push({ msg, mode }),
      (err) => r9StallErrs.push(err.message)
    );
    r9StallReader('Content-Type: application/json\r\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    assert.equal(r9StallErrs.length, 1);
    assert.equal(r9StallMsgs.length, 1);
    assert.equal(r9StallMsgs[0].msg.id, 1);

    const r9DupErrs = [];
    const r9DupMsgs = [];
    const r9DupReader = createFrameReader(
      (msg, mode) => r9DupMsgs.push({ msg, mode }),
      (err) => r9DupErrs.push(err.message)
    );
    r9DupReader(`Content-Length: ${Buffer.byteLength(pPing2)}\r\nContent-Length: 999\r\n\r\n${pPing2}`);
    assert.equal(r9DupErrs.length, 1);
    assert.match(r9DupErrs[0], /Duplicate Content-Length header/);
    assert.equal(r9DupMsgs.length, 0);

    const r9BigHdrErrs = [];
    const r9BigHdrReader = createFrameReader(() => {}, (err) => r9BigHdrErrs.push(err.message));
    r9BigHdrReader(`X-Huge: ${"a".repeat(17_000)}\r\nContent-Length: 2\r\n\r\n{}`);
    assert.equal(r9BigHdrErrs.length, 1);
    assert.match(r9BigHdrErrs[0], /exceeded 16KB/);

    // R11-SEC-M1
    for (const prefixBuf of [Buffer.from("\x0b"), Buffer.from("\x0c"), Buffer.from([0xa0])]) {
      const m1Errs = [];
      const m1Reader = createFrameReader(() => {}, (err) => m1Errs.push(err.message));
      m1Reader(Buffer.concat([prefixBuf, Buffer.from("{" + "a".repeat(16500) + "\nContent-Length: 5\n\n")]));
      assert.equal(m1Errs.length, 1);
    }

    // R11-A1-04
    const r11FoldCases = [
      { raw: `Content-Length:\r\nContent-Length: ${Buffer.byteLength(pPing2)}\r\n\r\n${pPing2}`, errRe: /Duplicate Content-Length header/, forbidRe: null },
      { raw: "Content-Length:\r\nX-Trace-Id: secret\r\n\r\n{}", errRe: /Invalid Content-Length:/, forbidRe: /X-Trace-Id|secret/ },
      { raw: "Content-Length:\r\nFoo: 2\r\n\r\n{}", errRe: /Invalid Content-Length:/, forbidRe: /Foo/ },
    ];
    for (const tc of r11FoldCases) {
      const r11FoldErrs = [], r11FoldMsgs = [];
      const r11FoldReader = createFrameReader((msg, mode) => r11FoldMsgs.push({ msg, mode }), (err) => r11FoldErrs.push(err.message));
      r11FoldReader(tc.raw);
      assert.equal(r11FoldErrs.length, 1);
      assert.match(r11FoldErrs[0], tc.errRe);
      if (tc.forbidRe) assert.doesNotMatch(r11FoldErrs[0], tc.forbidRe);
      assert.equal(r11FoldMsgs.length, 0);
    }
  });

  await section("r13", async () => {
    // R13-A1-01
    const r13Outside = mkdtempSync(join(tmpdir(), "dsaf-mcp-outside-"));
    try {
      writeFileSync(join(r13Outside, "leak.css"), ".x { color: #ff00aa; }\n");
      symlinkSync(r13Outside, join(scratch, "esc-link"));
      for (const [label, args] of [
        ["parent traversal", { target: join(scratch, "src"), scope: ".." }],
        ["file target with scope", { target: join(scratch, "src/tokens.css"), scope: ".." }],
        ["escaping symlink scope", { target: scratch, scope: "esc-link" }],
        ["non-string scope", { target: scratch, scope: 123 }],
        ["root escape scope", { target: scratch, scope: "/" }],
      ]) {
        const badRes = await dispatch({ jsonrpc: "2.0", id: 910, method: "tools/call", params: { name: "dsaf_tokens", arguments: args } });
        assert.equal(badRes.result.isError, true, `dsaf_tokens must reject ${label}`);
      }
      const r13AbsOk = await dispatch({ jsonrpc: "2.0", id: 911, method: "tools/call", params: { name: "dsaf_tokens", arguments: { target: scratch, scope: join(scratch, "src") } } });
      assert.notEqual(r13AbsOk.result.isError, true);
      assert.equal(JSON.parse(r13AbsOk.result.content[0].text).filesScanned.uiAndStyle, 2);
    } finally {
      rmSync(r13Outside, { recursive: true, force: true });
    }
  });

  await section("r14", async () => {
    // R14-A1-02/03
    for (const badScope of [false, 0, ["bin"]]) {
      const badAudit = await dispatch({ jsonrpc: "2.0", id: 920, method: "tools/call", params: { name: "dsaf_audit", arguments: { target: scratch, scope: badScope } } });
      assert.equal(badAudit.result.isError, true);
      assert.match(badAudit.result.content[0].text, /Parameter 'scope' must be a string\./);
    }
  });

  await section("changed-lines", async () => {
    // changedLines (CLI --changed-lines) on dsaf_hook_check and dsaf_audit.
    const clRepo = mkdtempSync(join(tmpdir(), "dsaf-mcp-changed-lines-"));
    try {
      const clGit = (...a) => spawnSync("git", ["-C", clRepo, "-c", "user.name=DSAF Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
      clGit("init", "-q");
      writeFileSync(join(clRepo, "a.css"), ".old:focus { outline: none; }\n");
      clGit("add", "-A");
      assert.equal(clGit("commit", "-q", "-m", "init").status, 0);
      writeFileSync(join(clRepo, "a.css"), ".old:focus { outline: none; }\n.new:focus { outline: none; }\n");
      const clCall = async (id, name, args) => (await dispatch({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { target: clRepo, ...args } } })).result;
      const clHook = await clCall(930, "dsaf_hook_check", { changedLines: "HEAD" });
      assert.notEqual(clHook.isError, true, clHook.content?.[0]?.text);
      const clHookJson = JSON.parse(clHook.content[0].text);
      assert.deepEqual(clHookJson.findings.map((f) => `${f.line}:${f.scope}`), ["1:pre-existing", "2:changed"]);
      assert.equal(clHookJson.changedLines.baseRef, "HEAD");
      assert.equal(clHookJson.passed, false, "a finding on a changed line fails the gate");
      const clPlain = JSON.parse((await clCall(931, "dsaf_hook_check", {})).content[0].text);
      assert.ok(!("changedLines" in clPlain) && clPlain.findings.every((f) => !("scope" in f)), "no scope without changedLines");
      writeFileSync(join(clRepo, "a.css"), ".old:focus { outline: none; }\n.new { color: inherit; }\n");
      const clClean = JSON.parse((await clCall(932, "dsaf_hook_check", { changedLines: "HEAD" })).content[0].text);
      assert.equal(clClean.passed, true, "only a pre-existing finding: the gate passes");
      assert.equal(clClean.changedLines.preExistingCount, 1);
      const clAudit = await clCall(933, "dsaf_audit", { changedLines: "HEAD" });
      assert.notEqual(clAudit.isError, true, clAudit.content?.[0]?.text);
      const clAuditJson = JSON.parse(clAudit.content[0].text);
      assert.equal(clAuditJson.changedLines.baseRef, "HEAD");
      assert.ok(clAuditJson.changedLines.preExistingCount >= 1);
      for (const [tool, ref, re] of [
        ["dsaf_hook_check", "no-such-ref", /unknown git ref/],
        ["dsaf_audit", "no-such-ref", /unknown git ref/],
        ["dsaf_hook_check", "--evil", /Invalid changedLines ref/],
        ["dsaf_audit", "HEAD -p", /Invalid changedLines ref/],
        ["dsaf_hook_check", "   ", /must not be empty/],
        ["dsaf_audit", 5, /must be a string/],
      ]) {
        const r = await clCall(934, tool, { changedLines: ref });
        assert.equal(r.isError, true, `${tool} changedLines=${JSON.stringify(ref)} is a tool error`);
        assert.match(r.content[0].text, re);
      }
    } finally {
      rmSync(clRepo, { recursive: true, force: true });
    }
  });

  await section("git-isolation", async () => {
    {
      // Issue 8: every MCP tool that runs git, on repositories whose own config would run commands.
      const fx = buildHostileGitFixtures(join(scratch, "hostile-git"));
      if (fx) {
        const gCall = async (name, args) => (await dispatch({ jsonrpc: "2.0", id: 940, method: "tools/call", params: { name, arguments: args } })).result;
        for (const [name, args] of [
          ["dsaf_rules_for", { target: fx.normal, diffBase: "main" }],
          ["dsaf_rules_for", { target: fx.unborn, diffBase: "HEAD" }],
          ["dsaf_classify_diff", { target: fx.normal, diffBase: "main" }],
          ["dsaf_hook_check", { target: fx.normal, changedLines: "main" }],
          ["dsaf_audit", { target: fx.normal, changedLines: "main" }],
          ["dsaf_hook_check", { target: fx.superproject, changedLines: "HEAD" }],
        ]) {
          const r = await gCall(name, args);
          assert.notEqual(r.isError, true, `${name}: ${r.content?.[0]?.text}`);
        }
        for (const [name, args] of [
          ["dsaf_classify_diff", { target: fx.bareSelf, diffBase: "HEAD" }],
          ["dsaf_hook_check", { target: join(fx.embeddedBare, "refs"), changedLines: "HEAD" }],
          ["dsaf_audit", { target: fx.bareSelf, changedLines: "HEAD" }],
        ]) {
          assert.equal((await gCall(name, args)).isError, true, `${name} refuses a bare repository`);
        }
        assert.deepEqual(fx.markers(), [], `the MCP tools run no repository setting: ${fx.markers()}`);
      }
    }
  });

  await section("output-dirs", async () => {
    {
      // Issue 9: dsaf_audit never writes its reports where an agent or editor loads instructions or settings from, and
      // never overwrites a reserved file DSAF did not write.
      const od = join(scratch, "outdir-guard");
      mkdirSync(join(od, "src"), { recursive: true });
      writeFileSync(join(od, "src/a.css"), ".a { color: #ff0000; }\n");
      mkdirSync(join(od, ".claude/commands"), { recursive: true });
      const odCall = async (args) => (await dispatch({ jsonrpc: "2.0", id: 950, method: "tools/call", params: { name: "dsaf_audit", arguments: { target: od, ...args } } })).result;
      const refused = [
        [{ outDir: ".claude/rules" }, ".claude"],
        [{ outDir: ".CLAUDE/commands" }, ".CLAUDE"],
        [{ outDir: ".github/instructions" }, ".github"],
        [{ outDir: ".cursor/rules" }, ".cursor"],
        [{ outDir: ".windsurf/rules" }, ".windsurf"],
        [{ outDir: ".agents/skills/x" }, ".agents"],
        [{ outDir: ".codex/prompts" }, ".codex"],
        [{ outDir: "docs/.roo/rules" }, ".roo"],
        [{ outDir: ".git/info" }, ".git"],
        [{ target: join(od, ".claude"), outDir: "commands" }, ".claude"],
      ];
      let linked = false;
      try {
        symlinkSync(join(od, ".claude/commands"), join(od, "reports"), process.platform === "win32" ? "junction" : "dir");
        linked = true;
      } catch {}
      if (linked) refused.push([{ outDir: "reports/x" }, ".claude"]);
      for (const [args, seg] of refused) {
        const r = await odCall(args);
        assert.equal(r.isError, true, `dsaf_audit refuses ${JSON.stringify(args)}`);
        assert.match(r.content[0].text, new RegExp(`Refusing outDir inside '\\${seg}'`));
      }
      assert.equal(existsSync(join(od, ".claude/commands/audit-summary.md")), false);
      assert.equal(existsSync(join(od, ".claude/commands/commands")), false);
      // A reserved file DSAF did not write is kept, even when "DSAF" appears in it below the first line.
      mkdirSync(join(od, "keep"), { recursive: true });
      const notes = "Team notes\nDSAF is our audit tool, keep this file\n";
      writeFileSync(join(od, "keep/audit-summary.md"), notes);
      const keepRes = await odCall({ outDir: "keep" });
      assert.equal(keepRes.isError, true);
      assert.match(keepRes.content[0].text, /Refusing to overwrite pre-existing non-DSAF file/);
      assert.equal(readFileSync(join(od, "keep/audit-summary.md"), "utf8"), notes);
      writeFileSync(join(od, "keep/audit-summary.md"), "# DSAF Unified Audit Summary\n");
      writeFileSync(join(od, "keep/tokens.json"), JSON.stringify({ schema: "other/1" }));
      assert.match((await odCall({ outDir: "keep" })).content[0].text, /Refusing to overwrite pre-existing non-DSAF file.*tokens\.json/);
      // A plain reports directory works, and a second run replaces DSAF's own files.
      for (let i = 0; i < 2; i++) {
        const r = await odCall({ outDir: "dsaf-report" });
        assert.notEqual(r.isError, true, r.content?.[0]?.text);
      }
      assert.match(readFileSync(join(od, "dsaf-report/audit-summary.md"), "utf8"), /^# DSAF /);
    }
  });

  const r14CliCwd = join(scratch, "r14-cli");
  mkdirSync(r14CliCwd, { recursive: true });
  await section("output-dirs-cli+r15", async () => {
    assert.equal(spawnSync(process.execPath, [mcpServerFile, "install", "./examples", "--dry-run"], { cwd: r14CliCwd, encoding: "utf8" }).status, 2);
    assert.equal(existsSync(join(r14CliCwd, ".mcp.json")), false);
    assert.equal(spawnSync(process.execPath, [mcpServerFile, "--dry-run", "--pin"], { cwd: r14CliCwd, input: "", encoding: "utf8" }).status, 2);

    // R15-A1-02/03
    assert.throws(() => resolveMcpTargets({ dir: "" }), /--dir.*non-empty/);
    assert.throws(() => resolveMcpTargets({ dir: "   " }), /--dir.*non-empty/);
    assert.throws(() => resolveMcpTargets({ scope: "project", cwd: "" }), /--cwd.*non-empty/);
    assert.throws(() => resolveMcpTargets({ scope: "project", cwd: "   " }), /--cwd.*non-empty/);
    assert.equal(spawnSync(process.execPath, [mcpServerFile, "install", "--dir", "", "--dry-run"], { cwd: r14CliCwd, encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [mcpServerFile, "install", "--cwd", " ", "--dry-run"], { cwd: r14CliCwd, encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [mcpServerFile, "install", "--tag", " ", "--dry-run"], { cwd: r14CliCwd, encoding: "utf8" }).status, 2);
    for (const [toolName, badArgs] of [
      ["dsaf_doctor", { target: scratch, dsCss: "bad" }],
      ["dsaf_hook_check", { target: scratch, tier: "bad" }],
      ["dsaf_hook_check", { target: scratch, dsCss: [123] }],
      ["dsaf_fix_preview", { target: scratch, rule: "bad" }],
      ["dsaf_fix_preview", { target: scratch, maxFiles: "2" }],
      ["dsaf_fix_preview", { target: scratch, maxFiles: 0 }],
      ["dsaf_fix_preview", { target: scratch, allowNear: "yes" }],
      ["dsaf_personas", { target: scratch, max: -1 }],
      ["dsaf_personas", { target: scratch, depth: "invalid" }],
      ["dsaf_figma_diff", { tokens: join(scratch, "src/tokens.css"), figma: 123 }],
      ["dsaf_figma_diff", { tokens: join(scratch, "src/tokens.css"), runtime: {} }],
      ["dsaf_figma_diff", { tokens: join(scratch, "src/tokens.css"), runtime: join(scratch, "src/tokens.css"), codeConnect: [] }],
      ["dsaf_figma_diff", { tokens: join(scratch, "src/tokens.css"), runtime: join(scratch, "src/tokens.css"), prefix: 42 }],
      ["dsaf_tokens", { target: scratch, includeDemos: "yes" }],
    ]) {
      const badCall = await dispatch({ jsonrpc: "2.0", id: 925, method: "tools/call", params: { name: toolName, arguments: badArgs } });
      assert.equal(badCall.result.isError, true, `${toolName} must reject invalid args`);
    }
  });

  await section("fix-preview-near", async () => {
    // dsaf_fix_preview allowNear: a near token match is listed in manualSkipped by default and planned with
    // allowNear: true; the preview stays read-only either way.
    {
      const nearDir = join(scratch, "fix-preview-near");
      mkdirSync(join(nearDir, ".git"), { recursive: true });
      writeFileSync(join(nearDir, "tokens.css"), ":root { --color-brand: #1d4ed8; }\n");
      const nearCss = ".card { color: #1e4ed9; }\n";
      writeFileSync(join(nearDir, "app.css"), nearCss);
      const previewNear = async (extra) => {
        const res = await dispatch({ jsonrpc: "2.0", id: 926, method: "tools/call", params: { name: "dsaf_fix_preview", arguments: { target: nearDir, ...extra } } });
        assert.notEqual(res.result.isError, true, `dsaf_fix_preview failed: ${JSON.stringify(res.result)}`);
        return JSON.parse(res.result.content[0].text);
      };
      const nearPatches = (plan) => plan.files.flatMap((f) => f.patches).filter((p) => p.ruleId === "dsaf/hardcoded-color");
      const rule = ["hardcoded-color"];
      assert.equal(nearPatches(await previewNear({ allowNear: true })).length, 0, "a color is replaced only when rule names it");
      const nearDefault = await previewNear({ rule });
      assert.equal(nearPatches(nearDefault).length, 0, "near match is not planned by default");
      assert.ok(nearDefault.manualSkipped.some((m) => /near match .*--allow-near/.test(m.reason)), "near match is listed with the opt-in");
      const nearOn = await previewNear({ rule, allowNear: true });
      assert.equal(nearPatches(nearOn).length, 1, "allowNear: true with rule plans the near match");
      assert.match(nearPatches(nearOn)[0].summary, /#1e4ed9 with var\(--color-brand, #1e4ed9\) \(near token match\)/);
      assert.equal(readFileSync(join(nearDir, "app.css"), "utf8"), nearCss, "dsaf_fix_preview never writes");
      // R14-tokens-17: `lang`, like `dsaf fix --lang`, plans the missing <html lang>.
      writeFileSync(join(nearDir, "page.html"), "<!DOCTYPE html>\n<html><head><title>T</title></head><body></body></html>\n");
      const langPatches = (plan) => plan.files.flatMap((f) => f.patches).filter((p) => p.ruleId === "dsaf/a11y-html-has-lang").map((p) => p.summary);
      assert.deepEqual(langPatches(await previewNear({})), []);
      assert.match(langPatches(await previewNear({ lang: "pt-br" })).join("|"), /pt-BR/, "R14-tokens-17");
      const badLang = await dispatch({ jsonrpc: "2.0", id: 927, method: "tools/call", params: { name: "dsaf_fix_preview", arguments: { target: nearDir, lang: "not a tag" } } });
      assert.equal(badLang.result.isError, true, "R14-tokens-17: an invalid tag is refused");
      // R14-agent-29: a preview scans nothing after the fix, so its dense line does not claim 0 findings are left.
      const dense = await dispatch({ jsonrpc: "2.0", id: 928, method: "tools/call", params: { name: "dsaf_fix_preview", arguments: { target: nearDir, format: "dense" } } });
      assert.match(dense.result.content[0].text, /^FIX\|dryRun=true\|beforeFloor=\d+\|files=\d+$/m, "R14-agent-29");
      // R14-agent-60: dense names every patch and every finding left to a person, and no planned file is "skipped".
      writeFileSync(join(nearDir, "bare.html"), "<!doctype html><html><head><title>t</title></head><body><main>x</main></body></html>\n");
      writeFileSync(join(nearDir, "ring.vue"), '<template><button class="outline-none">x</button></template>\n');
      const previewArgs = { target: nearDir, profile: "strict" };
      const asJson = await dispatch({ jsonrpc: "2.0", id: 929, method: "tools/call", params: { name: "dsaf_fix_preview", arguments: previewArgs } });
      const asDense = await dispatch({ jsonrpc: "2.0", id: 930, method: "tools/call", params: { name: "dsaf_fix_preview", arguments: { ...previewArgs, format: "dense" } } });
      const planJson = JSON.parse(asJson.result.content[0].text);
      const denseLines = asDense.result.content[0].text.split("\n");
      assert.ok(planJson.manualSkipped.some((m) => m.ruleId === "dsaf/a11y-html-has-lang") && planJson.files.some((f) => f.patches.length > 0), "R14-agent-60: the sample has both kinds");
      for (const f of planJson.files) {
        assert.ok(denseLines.includes(`FP|${f.rel}|patches=${f.patchCount}|skipped=${f.skipped.length}`), `R14-agent-60: ${f.rel}`);
        for (const p of f.patches) assert.ok(denseLines.includes(`PATCH|${f.rel}|${p.line}|${p.ruleId}|${p.summary}`), `R14-agent-60: patch ${p.ruleId}`);
      }
      for (const m of planJson.manualSkipped) assert.ok(denseLines.some((l) => l.startsWith(`MANUAL|${m.file}|${m.line}|${m.ruleId}|`)), `R14-agent-60: manual ${m.ruleId}`);
    }
  });

  await section("r16+r17", async () => {
    // R16-A1-01/02
    const r16Body = '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
    for (const smugglePayload of [
      `Content-Length: ${Buffer.byteLength(r16Body)}\r\nContent-Length: 999\r\n\r\n${r16Body}`,
      `Content-Length:\r\nContent-Length: ${Buffer.byteLength(r16Body)}\r\n\r\n${r16Body}`,
      `Content-Type: application/json\r\n\r\n${r16Body}`,
      `Content-Length: 40garbage\r\n\r\n${r16Body}`,
      `X-Huge: ${"a".repeat(17_000)}\r\nContent-Length: ${Buffer.byteLength(r16Body)}\r\n\r\n${r16Body}`,
    ]) {
      const sMsgs = [], sErrs = [];
      createFrameReader((m, mode) => sMsgs.push({ m, mode }), (e) => sErrs.push(e.message))(smugglePayload);
      assert.equal(sErrs.length, 1);
      assert.equal(sMsgs.length, 0);
    }

    const r16SplitMsgs = [], r16SplitErrs = [];
    const r16SplitReader = createFrameReader((m, mode) => r16SplitMsgs.push({ m, mode }), (e) => r16SplitErrs.push(e.message));
    const r16ValidNext = JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" });
    r16SplitReader(`Content-Length: ${Buffer.byteLength(r16Body)}\r\nContent-Length: 999\r\n\r\n`);
    r16SplitReader(r16Body);
    r16SplitReader(`Content-Length: ${Buffer.byteLength(r16ValidNext)}\r\n\r\n${r16ValidNext}`);
    assert.equal(r16SplitErrs.length, 1);
    assert.deepEqual(r16SplitMsgs, [{ m: { jsonrpc: "2.0", id: 99, method: "ping" }, mode: "content-length" }]);

    const r16BigSplitMsgs = [], r16BigSplitErrs = [];
    const r16BigSplitReader = createFrameReader((m, mode) => r16BigSplitMsgs.push({ m, mode }), (e) => r16BigSplitErrs.push(e.message));
    r16BigSplitReader(`X-Huge: ${"a".repeat(17_000)}`);
    r16BigSplitReader(`tail\r\nContent-Length: ${Buffer.byteLength(r16Body)}\r\n\r\n${r16Body}`);
    assert.equal(r16BigSplitErrs.length, 1);
    assert.equal(r16BigSplitMsgs.length, 0);

    assert.equal((await dispatch({ jsonrpc: "2.0", id: 926, method: "tools/call", params: { name: "dsaf_audit", arguments: { target: scratch, outDir: "   " } } })).result.isError, true);

    // R17-R18
    for (const badHdrPayload of [
      `Content-Length: 999\r\nX_Bad: 1\r\n\r\n${r16Body}`,
      `X-Ok: 1\r\nX_Bad: 2\r\nContent-Length: 999\r\n\r\n${r16Body}`,
    ]) {
      const mMsgs = [], mErrs = [];
      createFrameReader((m, mode) => mMsgs.push({ m, mode }), (e) => mErrs.push(e.message))(badHdrPayload);
      assert.equal(mErrs.length, 1);
      assert.equal(mMsgs.length, 0);
    }

    assert.throws(() => installMcpConfig({ agent: "claude", scope: "project", cwd: r14CliCwd, pin: true, packageTag: "next" }), /Cannot combine --pin and --tag/);
    assert.throws(() => installMcpConfig({ agent: "claude", scope: "project", cwd: r14CliCwd, packageTag: "foo bar" }), /Invalid --tag/);
    assert.throws(() => installMcpConfig({ agent: "claude", scope: "project", cwd: r14CliCwd, packageTag: "@bad" }), /Invalid --tag/);
    assert.equal(spawnSync(process.execPath, [mcpServerFile, "install", "--tag", "foo bar", "--dry-run"], { cwd: r14CliCwd, encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [mcpServerFile, "install", "--pin", "--tag", "next", "--dry-run"], { cwd: r14CliCwd, encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [mcpServerFile, "install", "--tag", "", "--dry-run"], { cwd: r14CliCwd, encoding: "utf8" }).status, 2);

    for (const wsScope of ["", "   "]) {
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 930, method: "tools/call", params: { name: "dsaf_tokens", arguments: { target: scratch, scope: wsScope } } })).result.isError, true);
    }
    assert.equal((await dispatch({ jsonrpc: "2.0", id: 931, method: "tools/call", params: { name: "dsaf_evolve_status", arguments: { target: scratch } } })).error.code, -32602);
    assert.equal((await dispatch({ jsonrpc: "2.0", id: 932, method: "tools/call", params: { name: "dsaf_personas", arguments: { target: join(scratch, "nonexistent-dir") } } })).result.isError, true);

    const r18Msgs = [], r18Errs = [];
    createFrameReader((m, mode) => r18Msgs.push({ m, mode }), (e) => r18Errs.push(e.message))(`X_Bad: 1\r\nContent-Length: ${Buffer.byteLength(r16Body)}\r\n\r\n${r16Body}`);
    assert.equal(r18Errs.length, 1);
    assert.equal(r18Msgs.length, 0);

    for (const [toolName, badArgs] of [
      ["dsaf_audit", { target: scratch, scope: "" }],
      ["dsaf_audit", { target: scratch, figmaPath: "" }],
      ["dsaf_audit", { target: scratch, outDir: "" }],
      ["dsaf_hook_check", { target: scratch, tier: "" }],
      ["dsaf_personas", { target: scratch, depth: "" }],
      ["dsaf_personas", { target: scratch, customPath: "" }],
      ["dsaf_figma_diff", { tokens: join(scratch, "src/tokens.css"), figma: "" }],
      ["dsaf_figma_diff", { tokens: join(scratch, "src/tokens.css"), runtime: "" }],
    ]) {
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 935, method: "tools/call", params: { name: toolName, arguments: badArgs } })).result.isError, true);
    }

    const r18Home = join(scratch, "r18-home-mcp");
    const r18RegularFile = join(scratch, "r18-not-a-dir.txt");
    mkdirSync(r18Home, { recursive: true });
    writeFileSync(join(r18Home, ".gemini"), "not-a-dir\n");
    writeFileSync(r18RegularFile, "not a dir\n");
    assert.throws(() => installMcpConfig({ agent: "claude,antigravity", scope: "user", home: r18Home }), /not a (?:valid )?directory/);
    assert.equal(existsSync(join(r18Home, ".claude.json")), false);
    assert.throws(() => installMcpConfig({ agent: "claude", scope: "project", cwd: r18RegularFile, dryRun: true }), /not a (?:valid )?directory/);
    assert.throws(() => installMcpConfig({ agent: "claude", dir: r18RegularFile, dryRun: true }), /not a (?:valid )?directory/);
  });

  await section("r19+r21+r22+r23+r24", async () => {
    // R19-R20
    {
      const r19Msgs = [], r19Errs = [];
      const r19Reader = createFrameReader((m, mode) => r19Msgs.push({ id: m.id, mode }), (e) => r19Errs.push(e.message));
      const b1 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
      r19Reader(`Content-Length: ${Buffer.byteLength(b1)}\r\nContent-Length: 999\r\n\r\n`);
      r19Reader(b1);
      r19Reader(formatMcpResponse({ jsonrpc: "2.0", id: 2, method: "ping" }, "content-length"));
      r19Reader(formatMcpResponse({ jsonrpc: "2.0", id: 3, method: "ping" }, "content-length"));
      assert.deepEqual(r19Errs, ["Duplicate Content-Length header"]);
      assert.deepEqual(r19Msgs, [{ id: 2, mode: "content-length" }, { id: 3, mode: "content-length" }]);
    }
    const hookTool = TOOL_DEFINITIONS.find((t) => t.name === "dsaf_hook_check");
    assert.deepEqual(hookTool.inputSchema.properties.tier.enum, ["floor", "reflex", "all"]);
    assert.equal(TOOL_DEFINITIONS.find((t) => t.name === "dsaf_fix_preview").inputSchema.properties.maxFiles.type, "integer");
    assert.equal(TOOL_DEFINITIONS.find((t) => t.name === "dsaf_personas").inputSchema.properties.max.type, "integer");

    {
      const r20CoalMsgs = [], r20CoalErrs = [];
      const r20CoalReader = createFrameReader((m, mode) => r20CoalMsgs.push({ id: m.id, mode }), (e) => r20CoalErrs.push(e.message));
      const b1 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
      r20CoalReader(
        `Content-Length: ${Buffer.byteLength(b1)}\r\nContent-Length: 999\r\n\r\n${b1}` +
          formatMcpResponse({ jsonrpc: "2.0", id: 2, method: "ping" }, "content-length") +
          formatMcpResponse({ jsonrpc: "2.0", id: 3, method: "ping" }, "content-length")
      );
      assert.deepEqual(r20CoalErrs, ["Duplicate Content-Length header"]);
      assert.deepEqual(r20CoalMsgs, [{ id: 2, mode: "content-length" }, { id: 3, mode: "content-length" }]);

      const r20CtMsgs = [], r20CtErrs = [];
      const r20CtReader = createFrameReader((m, mode) => r20CtMsgs.push({ id: m.id, mode }), (e) => r20CtErrs.push(e.message));
      r20CtReader(`Content-Type: application/json\r\n\r\n${b1}` + formatMcpResponse({ jsonrpc: "2.0", id: 4, method: "ping" }, "content-length"));
      assert.deepEqual(r20CtErrs, ["Missing Content-Length header"]);
      assert.deepEqual(r20CtMsgs, [{ id: 4, mode: "content-length" }]);

      for (const [pfx, rest] of [["Content-Len", "gth: "], ["Con", "tent-Length: "]]) {
        const pMsgs = [], pErrs = [];
        const pReader = createFrameReader((m, mode) => pMsgs.push({ id: m.id, mode }), (e) => pErrs.push(e.message));
        const okPayload = JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" });
        pReader("Content-Type: application/json\r\n\r\n");
        pReader(Buffer.concat([Buffer.from("{"), Buffer.alloc(10 * 1024 * 1024 + 32, 0x78), Buffer.from(`\n${pfx}`)]));
        pReader(`${rest}${Buffer.byteLength(okPayload)}\r\n\r\n${okPayload}`);
        assert.deepEqual(pErrs, ["Missing Content-Length header"]);
        assert.deepEqual(pMsgs, [{ id: 5, mode: "content-length" }]);
      }
    }

    const r20MixedDir = join(scratch, "r20-mixed");
    mkdirSync(r20MixedDir, { recursive: true });
    writeFileSync(join(r20MixedDir, "floorOnly.css"), ".a:focus { outline: none; }\n");
    const r20FloorOnlyReflex = JSON.parse(
      (await dispatch({ jsonrpc: "2.0", id: 940, method: "tools/call", params: { name: "dsaf_hook_check", arguments: { target: join(r20MixedDir, "floorOnly.css"), tier: "reflex" } } })).result.content[0].text
    );
    assert.equal(r20FloorOnlyReflex.passed, true);
    assert.equal(r20FloorOnlyReflex.counts.floor, 0);
    assert.equal(r20FloorOnlyReflex.counts.reflex, 0);
    writeFileSync(join(r20MixedDir, "both.css"), ".a:focus { outline: none; }\n.b { color: #ff00aa; }\n");
    const r20BothReflex = JSON.parse(
      (await dispatch({ jsonrpc: "2.0", id: 941, method: "tools/call", params: { name: "dsaf_hook_check", arguments: { target: join(r20MixedDir, "both.css"), tier: "reflex" } } })).result.content[0].text
    );
    assert.equal(r20BothReflex.passed, false);
    assert.equal(r20BothReflex.counts.floor, 0);
    assert.equal(r20BothReflex.counts.reflex, 1);

    const figmaDiffTool = TOOL_DEFINITIONS.find((t) => t.name === "dsaf_figma_diff");
    assert.deepEqual(figmaDiffTool.inputSchema.anyOf, [{ required: ["figma"] }, { required: ["runtime"] }]);
    const docTool = TOOL_DEFINITIONS.find((t) => t.name === "dsaf_doctor");
    assert.equal(docTool.inputSchema.properties.scope.type, "string");
    assert.equal(docTool.inputSchema.properties.offline.type, "boolean");
    const docSubDir = join(scratch, "r20-doc-sub");
    mkdirSync(join(docSubDir, "apps/web"), { recursive: true });
    writeFileSync(join(docSubDir, "bad.css"), ".bad:focus { outline: none; }\n");
    writeFileSync(join(docSubDir, "apps/web/btn.css"), ".b { color: var(--fg); }\n");
    const docOptCall = JSON.parse(
      (await dispatch({ jsonrpc: "2.0", id: 942, method: "tools/call", params: { name: "dsaf_doctor", arguments: { target: docSubDir, scope: "apps/web", offline: true } } })).result.content[0].text
    );
    assert.equal(docOptCall.schema, "dsaf-doctor/1");
    assert.match(docOptCall.checks.find((c) => c.id === "waiver_and_floor_hygiene").detail, /Scanned 1 UI file\(s\): 0 Floor findings/);
    assert.match(docOptCall.checks.find((c) => c.id === "cli_update_freshness").detail, /(?:offline mode|cached|latest)/i);

    // R21
    const r21BigMsgs = [], r21BigErrs = [];
    const r21PingBody = JSON.stringify({ jsonrpc: "2.0", id: 943, method: "ping" });
    createFrameReader((msg, mode) => r21BigMsgs.push({ msg, mode }), (err) => r21BigErrs.push(err.message))(
      `X_Bad: ${"a".repeat(17_000)}\r\nContent-Length: 2\r\n\r\n{}Content-Length: ${Buffer.byteLength(r21PingBody)}\r\n\r\n${r21PingBody}`
    );
    assert.equal(r21BigErrs.length, 1);
    assert.equal(r21BigMsgs.length, 1);
    assert.equal(r21BigMsgs[0].msg.id, 943);

    const prevUpCache = process.env.DSAF_UPDATE_CACHE;
    const prevNoUp = process.env.DSAF_NO_UPDATE_CHECK;
    const prevCi = process.env.CI;
    const r21CacheFile = join(scratch, "r21-update-cache.json");
    writeFileSync(r21CacheFile, JSON.stringify({ schema: "dsaf-update-cache/1", latestVersion: "9999.9.9", checkedAt: new Date().toISOString() }));
    try {
      process.env.DSAF_UPDATE_CACHE = r21CacheFile;
      delete process.env.DSAF_NO_UPDATE_CHECK;
      delete process.env.CI;
      const docOnlineCall = JSON.parse(
        (await dispatch({ jsonrpc: "2.0", id: 944, method: "tools/call", params: { name: "dsaf_doctor", arguments: { target: docSubDir, scope: "apps/web", offline: false } } })).result.content[0].text
      );
      assert.equal(docOnlineCall.checks.find((c) => c.id === "cli_update_freshness").status, "WARN");
    } finally {
      if (prevUpCache === undefined) delete process.env.DSAF_UPDATE_CACHE;
      else process.env.DSAF_UPDATE_CACHE = prevUpCache;
      if (prevNoUp === undefined) delete process.env.DSAF_NO_UPDATE_CHECK;
      else process.env.DSAF_NO_UPDATE_CHECK = prevNoUp;
      if (prevCi === undefined) delete process.env.CI;
      else process.env.CI = prevCi;
    }

    // R22-R59 framing, symlinks, doctor scope
    const r22Ping2 = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
    const r22PingFrame3 = formatMcpResponse({ jsonrpc: "2.0", id: 3, method: "ping" }, "content-length");
    {
      const mMsgs = [], mErrs = [];
      createFrameReader((m, mode) => mMsgs.push({ id: m.id, mode }), (e) => mErrs.push(e.message))(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n` +
          `X_Bad: ${"a".repeat(17_000)}\r\nContent-Length: ${Buffer.byteLength(r22Ping2)}\r\n\r\n${r22Ping2}` +
          r22PingFrame3
      );
      assert.equal(mErrs.length, 1);
      assert.deepEqual(mMsgs, [{ id: 1, mode: "ndjson" }, { id: 3, mode: "content-length" }]);
    }
    for (const [tailFirst, secondHead] of [[`X_Bad: ${"a".repeat(17_000)}`, "\r\n"], [`X_Bad: ${"a".repeat(17_000)}\r\n`, ""]]) {
      for (const priorNdjson of [false, true]) {
        const sMsgs = [], sErrs = [];
        const sReader = createFrameReader((m, mode) => sMsgs.push({ id: m.id, mode }), (e) => sErrs.push(e.message));
        if (priorNdjson) sReader(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
        sReader(tailFirst);
        sReader(`${secondHead}Content-Length: ${Buffer.byteLength(r22Ping2)}\r\n\r\n${r22Ping2}${r22PingFrame3}`);
        assert.equal(sErrs.length, 1);
        assert.deepEqual(sMsgs, priorNdjson ? [{ id: 1, mode: "ndjson" }, { id: 3, mode: "content-length" }] : [{ id: 3, mode: "content-length" }]);
      }
    }

    const r22MissingCache = join(scratch, "r22-never-created-cache.json");
    try {
      process.env.DSAF_UPDATE_CACHE = r22MissingCache;
      delete process.env.DSAF_NO_UPDATE_CHECK;
      const badDocTarget = await dispatch({ jsonrpc: "2.0", id: 945, method: "tools/call", params: { name: "dsaf_doctor", arguments: { target: join(scratch, "no-such-dir"), offline: false } } });
      assert.equal(badDocTarget.result.isError, true);
      assert.equal(existsSync(r22MissingCache), false);
    } finally {
      if (prevUpCache === undefined) delete process.env.DSAF_UPDATE_CACHE;
      else process.env.DSAF_UPDATE_CACHE = prevUpCache;
      if (prevNoUp === undefined) delete process.env.DSAF_NO_UPDATE_CHECK;
      else process.env.DSAF_NO_UPDATE_CHECK = prevNoUp;
    }

    // R23
    const r23Ping = JSON.stringify({ jsonrpc: "2.0", id: 23, method: "ping" });
    const r23Frame = formatMcpResponse({ jsonrpc: "2.0", id: 23, method: "ping" }, "content-length");
    for (const ws of ["\r", "\v"]) {
      const m = [], e = [];
      createFrameReader((msg) => m.push(msg), (err) => e.push(err.message))(`Content-Length: ${Buffer.byteLength(r23Ping)}\r\nContent-Length${ws}: 999\r\n\r\n${r23Ping}`);
      assert.equal(m.length, 0);
      assert.equal(e.length > 0, true);
    }
    for (const badChunks of [[`Bad Header: ${"a".repeat(17000)}`, `\r\n${r23Frame}`], [`X_Bad: 1\r\n`, r23Frame]]) {
      const m = [], e = [];
      const rdr = createFrameReader((msg) => m.push(msg), (err) => e.push(err.message));
      badChunks.forEach((c) => rdr(c));
      assert.equal(m.length, 0);
      assert.equal(e.length > 0, true);
    }
    for (const recChunks of [
      [`Content-Length: 7\r\nContent-Length: 999\r\n\r\n{"a":1}${r23Frame}`],
      [`Content-Length: 5\r\nContent-Length: 999\r\n\r\nhello\r\n${r23Frame}`],
      [`Content-Length: 7\r\nX-Huge: ${"a".repeat(17000)}\r\n\r\n{"a":1}`, r23Frame],
      [`Content-Length: 5\r\nX-Huge: ${"a".repeat(17000)}\r\nhello\r\n`, r23Frame],
    ]) {
      const m = [];
      const rdr = createFrameReader((msg) => m.push(msg.id), () => {});
      recChunks.forEach((c) => rdr(c));
      assert.deepEqual(m, [23]);
    }

    const r23FdDir = join(scratch, "r23-figmadiff");
    mkdirSync(join(r23FdDir, "dir"), { recursive: true });
    writeFileSync(join(r23FdDir, "tok.css"), ":root { --a: #111; }\n");
    writeFileSync(join(r23FdDir, "null.json"), "null");
    writeFileSync(join(r23FdDir, "arr.json"), "[]");
    for (const badFdArgs of [
      { tokens: join(r23FdDir, "tok.css"), figma: join(r23FdDir, "null.json") },
      { tokens: join(r23FdDir, "tok.css"), figma: join(r23FdDir, "arr.json") },
      { tokens: join(r23FdDir, "tok.css"), figma: join(r23FdDir, "dir") },
      { tokens: join(r23FdDir, "tok.css"), runtime: join(r23FdDir, "null.json") },
    ]) {
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 2304, method: "tools/call", params: { name: "dsaf_figma_diff", arguments: badFdArgs } })).result.isError, true);
    }

    const r23CiCache = join(scratch, "r23-ci-cache.json");
    try {
      process.env.CI = "true";
      delete process.env.DSAF_NO_UPDATE_CHECK;
      process.env.DSAF_UPDATE_CACHE = r23CiCache;
      const docCi = JSON.parse(
        (await dispatch({ jsonrpc: "2.0", id: 2305, method: "tools/call", params: { name: "dsaf_doctor", arguments: { target: docSubDir, offline: false } } })).result.content[0].text
      );
      assert.doesNotMatch(docCi.checks.find((c) => c.id === "cli_update_freshness").detail, /\(online\)/);
      assert.equal(existsSync(r23CiCache), false);
    } finally {
      if (prevUpCache === undefined) delete process.env.DSAF_UPDATE_CACHE;
      else process.env.DSAF_UPDATE_CACHE = prevUpCache;
      if (prevNoUp === undefined) delete process.env.DSAF_NO_UPDATE_CHECK;
      else process.env.DSAF_NO_UPDATE_CHECK = prevNoUp;
      if (prevCi === undefined) delete process.env.CI;
      else process.env.CI = prevCi;
    }

    const r23EscRepo = join(scratch, "r23-esc-mcp");
    mkdirSync(r23EscRepo, { recursive: true });
    const r23OutMcp = join(scratch, "r23-out-mcp.json");
    writeFileSync(r23OutMcp, '{"keep":1}');
    symlinkSync(r23OutMcp, join(r23EscRepo, ".mcp.json"));
    assert.throws(() => installMcpConfig({ cwd: r23EscRepo, scope: "project", agent: "claude", dryRun: false }), /escapes/i);
    rmSync(join(r23EscRepo, ".mcp.json"));
    writeFileSync(join(r23EscRepo, ".mcp.json"), '{"mcpServers":[]}');
    assert.throws(() => installMcpConfig({ cwd: r23EscRepo, scope: "project", agent: "claude", dryRun: false }), /mcpServers/i);
    assert.equal(spawnSync(process.execPath, [mcpServerFile, "install", "--dir", scratch, "--scope", "bogus", "--agent", "bogus", "--dry-run"], { encoding: "utf8" }).status, 2);

    // R24-R59 & R146-R155 framing & symlink install regressions
    for (const [hdrPad, splitSecond] of [
      [`X-Pad: ${"a".repeat(17000)}\r\nContent-Len`, `gth: ${Buffer.byteLength(r23Ping)}\r\n\r\n${r23Ping}`],
      [`X-Pad: ${"a".repeat(17000)}\r\nContent-Ty`, `pe: application/vscode-jsonrpc\r\nContent-Length: ${Buffer.byteLength(r23Ping)}\r\n\r\n${r23Ping}`],
      [`X-Pad: ${"a".repeat(17000)}\r\n   `, `Content-Length: ${Buffer.byteLength(r23Ping)}\r\n\r\n${r23Ping}`],
    ]) {
      const m = [], e = [];
      const rdr = createFrameReader((msg) => m.push(msg.id), (err) => e.push(err.message));
      rdr(hdrPad);
      rdr(splitSecond);
      assert.equal(m.length, 0);
      assert.equal(e.length, 1);
    }
    {
      const m = [], e = [];
      const rdr = createFrameReader((msg) => m.push(msg.id), (err) => e.push(err.message));
      rdr(`{"jsonrpc":"2.0","id":1,"params":"${"a".repeat(10 * 1024 * 1024 + 64)}`);
      rdr("a".repeat(1024));
      rdr('"}\n');
      assert.equal(m.length, 0);
      assert.equal(e.length, 1);
    }
    {
      const m = [], e = [];
      const rdr = createFrameReader((msg) => m.push(msg.id), (err) => e.push(err.message));
      rdr(`[${" ".repeat(10 * 1024 * 1024 + 64)}`);
      rdr(`,\n{"jsonrpc":"2.0","id":77,"method":"tools/list"}\n]\n`);
      rdr(`{"jsonrpc":"2.0","id":78,"method":"ping"}\n`);
      assert.deepEqual(m, [78]);
      assert.equal(e.length, 1);
    }
    assert.equal(resolveMcpTargets({ agent: "claude", scope: "PROJECT", cwd: scratch })[0].scope, "project");

    {
      const r30Proj = join(scratch, "r30-mcp-proj"), r30Home = join(scratch, "r30-mcp-home"), r30Dir = join(scratch, "r30-mcp-dir");
      mkdirSync(r30Proj, { recursive: true });
      mkdirSync(r30Home, { recursive: true });
      mkdirSync(r30Dir, { recursive: true });
      const r30Shared = join(r30Proj, "shared.json"), r30Outside = join(scratch, "r30-outside-secret.json"), r30DirVictim = join(scratch, "r30-dir-victim.json");
      writeFileSync(r30Shared, '{"keep":"shared"}\n');
      writeFileSync(r30Outside, '{"keep":"outside"}\n');
      writeFileSync(r30DirVictim, '{"keep":"dir"}\n');
      symlinkSync(r30Shared, join(r30Proj, ".mcp.json"));
      symlinkSync(r30Outside, join(r30Home, ".claude.json"));
      symlinkSync(r30DirVictim, join(r30Dir, "custom-mcp.json"));
      for (const dr of [true, false]) {
        assert.throws(() => installMcpConfig({ agent: "claude", scope: "project", cwd: r30Proj, dryRun: dr }), /symlinked MCP config target/i);
        assert.throws(() => installMcpConfig({ agent: "claude", scope: "user", home: r30Home, dryRun: dr }), /symlinked MCP config target/i);
        assert.throws(() => installMcpConfig({ dir: join(r30Dir, "custom-mcp.json"), dryRun: dr }), /symlinked MCP config target/i);
      }
    }
  });

  await section("batches", async () => {
    // Batch arrays + framing resync + escaping symlinks in dsaf_hook_check/dsaf_tokens
    const emptyBatch = await dispatch([]);
    assert.equal(emptyBatch.error.code, -32600);
    assert.equal(await dispatch([{ jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", method: "ping" }]), null);
    const mixedBatch = await dispatch([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }, 42, [{ jsonrpc: "2.0", id: 3, method: "ping" }]]);
    assert.equal(mixedBatch.length, 4);

    const r48Out = join(scratch, "r48-outside"), r48Repo = join(scratch, "r48-repo");
    mkdirSync(join(r48Out, "sub"), { recursive: true });
    mkdirSync(join(r48Repo, "src"), { recursive: true });
    writeFileSync(join(r48Out, "leak.css"), ".bad:focus { outline: none; color: #ff00aa; }\n");
    writeFileSync(join(r48Out, "sub/dir-leak.css"), ".dir-bad:focus { outline: none; }\n");
    writeFileSync(join(r48Out, "leak.tokens.json"), JSON.stringify({ $type: "color", brand: { bad: { $value: "#ff00aa" } } }));
    writeFileSync(join(r48Repo, "src/ok.css"), ".ok:focus-visible { outline: 2px solid var(--focus); }\n");
    symlinkSync(join(r48Out, "leak.css"), join(r48Repo, "src/leak-link.css"));
    symlinkSync(join(r48Out, "sub"), join(r48Repo, "src/ext-dir"));
    symlinkSync(join(r48Out, "leak.tokens.json"), join(r48Repo, "leak.tokens.json"));

    const r48HookData = JSON.parse((await dispatch({ jsonrpc: "2.0", id: 4801, method: "tools/call", params: { name: "dsaf_hook_check", arguments: { target: r48Repo, tier: "all" } } })).result.content[0].text);
    assert.equal(r48HookData.filesScanned, 1);
    assert.equal(r48HookData.passed, true);
    const r48TokData = JSON.parse((await dispatch({ jsonrpc: "2.0", id: 4802, method: "tools/call", params: { name: "dsaf_tokens", arguments: { target: r48Repo } } })).result.content[0].text);
    assert.equal(r48TokData.filesScanned.tokenJson, 0);
    assert.equal(r48TokData.filesScanned.uiAndStyle, 1);

    const r59Repo = join(scratch, "r59-scope-repo"), r59Other = join(scratch, "r59-other-cwd");
    mkdirSync(join(r59Repo, "styles"), { recursive: true });
    mkdirSync(join(r59Repo, "apps/web/src"), { recursive: true });
    mkdirSync(r59Other, { recursive: true });
    writeFileSync(join(r59Repo, "styles/ds.css"), ".btn:focus-visible { outline: 2px solid #1d4ed8; }\n");
    writeFileSync(join(r59Repo, "apps/web/src/app.css"), ".btn { outline: none; }\n");
    const prevCwd59 = process.cwd();
    process.chdir(r59Other);
    try {
      const r59DocRes = await dispatch({
        jsonrpc: "2.0",
        id: 5901,
        method: "tools/call",
        params: { name: "dsaf_doctor", arguments: { target: r59Repo, scope: "apps/web", dsCss: ["styles/ds.css"], offline: true } },
      });
      assert.equal(Boolean(r59DocRes.result?.isError), false);
      assert.equal(JSON.parse(r59DocRes.result.content[0].text).checks.find((c) => c.id === "waiver_and_floor_hygiene")?.status, "OK");
    } finally {
      process.chdir(prevCwd59);
    }
  });

  await section("r146", async () => {
    // R146
    const r146Cwd = join(scratch, "r146-flag-mcp");
    mkdirSync(r146Cwd, { recursive: true });
    for (const flagArg of ["--dir=-h", "--dir=--json", "--cwd=-h"]) {
      const res = spawnSync(process.execPath, [mcpServerFile, "install", flagArg], { cwd: r146Cwd, encoding: "utf8" });
      assert.equal(res.status, 2);
      assert.match(res.stderr, /CLI flag/i);
    }
  });

  await section("wave-4", async () => {
    // Wave 4 + lazy-load proof + stdio E2E
    {
      const w4Dir = join(scratch, "w4-tools");
      mkdirSync(join(w4Dir, "src/components/ui"), { recursive: true });
      writeFileSync(join(w4Dir, "package.json"), JSON.stringify({ name: "w4-app", dependencies: { react: "^19.0.0" } }));
      writeFileSync(join(w4Dir, "src/components/ui/Button.tsx"), "export function Button({ children }: any) { return <button>{children}</button>; }\n");
      writeFileSync(join(w4Dir, "src/Page.tsx"), "import { Button } from '@/components/ui/Button';\nexport const Page = () => <div><Button>Go</Button><input aria-label=\"Input\" /></div>;\n");
      writeFileSync(join(w4Dir, "src/app.css"), ".bad { width: 100vw; color: #ff00aa; }\n");
      writeFileSync(join(w4Dir, "DESIGN.md"), `---\nversion: "${MCP_SERVER_VERSION}"\nname: "W4 DS"\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n  primary: "#1d4ed8"\n  on-primary: "#ffffff"\n---\n# W4 DS\n`);

      assert.equal(JSON.parse((await dispatch({ jsonrpc: "2.0", id: 6001, method: "tools/call", params: { name: "dsaf_design_md", arguments: { target: w4Dir } } })).result.content[0].text).schema, "dsaf-design-md/1");
      assert.equal(JSON.parse((await dispatch({ jsonrpc: "2.0", id: 6002, method: "tools/call", params: { name: "dsaf_adoption", arguments: { target: w4Dir } } })).result.content[0].text).dsInstances, 1);
      assert.equal(JSON.parse((await dispatch({ jsonrpc: "2.0", id: 6003, method: "tools/call", params: { name: "dsaf_ds_manifest", arguments: { target: w4Dir } } })).result.content[0].text).schema, "dsaf-ds-manifest/1");
      assert.deepEqual(JSON.parse((await dispatch({ jsonrpc: "2.0", id: 6004, method: "tools/call", params: { name: "dsaf_rules_for", arguments: { target: w4Dir, paths: ["src/app.css", "src/Page.tsx"] } } })).result.content[0].text).domains, ["css", "jsx"]);

      const sampleDiff = "diff --git a/src/app.css b/src/app.css\n--- a/src/app.css\n+++ b/src/app.css\n@@ -1 +1 @@\n+.btn { pointer-events: none; color: #ff00aa; }";
      assert.equal(JSON.parse((await dispatch({ jsonrpc: "2.0", id: 6005, method: "tools/call", params: { name: "dsaf_classify_diff", arguments: { diffText: sampleDiff } } })).result.content[0].text).bucket, "interaction-affecting");

      const auditJsonCall = await dispatch({ jsonrpc: "2.0", id: 6007, method: "tools/call", params: { name: "dsaf_audit", arguments: { target: w4Dir } } });
      const auditDenseCall = await dispatch({ jsonrpc: "2.0", id: 6008, method: "tools/call", params: { name: "dsaf_audit", arguments: { target: w4Dir, format: "dense" } } });
      assert.ok(auditDenseCall.result.content[0].text.length <= auditJsonCall.result.content[0].text.length * 0.5);
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 6009, method: "tools/call", params: { name: "dsaf_recon", arguments: { target: w4Dir, format: "xml" } } })).result.isError, true);

      const mcpSrc = readFileSync(mcpServerFile, "utf8");
      const staticSpecs = [...mcpSrc.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
      assert.ok(
        staticSpecs.every((s) => s.startsWith("node:") || ["./command-manifest.mjs", "./lib/config-files.mjs", "./version.mjs"].includes(s)),
        `mcp-server.mjs static imports must be ONLY Node built-ins + ./command-manifest.mjs + ./lib/config-files.mjs + ./version.mjs, found: ${staticSpecs.join(", ")}`
      );
      const lazyProbe = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          [
            'import inspector from "node:inspector";',
            "const s = new inspector.Session(); s.connect();",
            "const urls = [];",
            's.on("Debugger.scriptParsed", (m) => { if (m.params.url.endsWith(".mjs")) urls.push(m.params.url); });',
            'await new Promise((r) => s.post("Debugger.enable", r));',
            `const mod = await import(${JSON.stringify(pathToFileURL(mcpServerFile).href)});`,
            "const d = mod.createMcpDispatcher();",
            'const r1 = await d({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });',
            'const r2 = await d({ jsonrpc: "2.0", id: 2, method: "tools/list" });',
            "s.disconnect();",
            "console.log(JSON.stringify({ ver: r1.result.serverInfo.version, toolCount: r2.result.tools.length, urls }));",
          ].join("\n"),
        ],
        { encoding: "utf8" }
      );
      assert.equal(lazyProbe.status, 0, `Lazy probe failed: ${lazyProbe.stderr}`);
      const lazyOut = JSON.parse(lazyProbe.stdout);
      assert.equal(lazyOut.ver, MCP_SERVER_VERSION);
      assert.equal(lazyOut.toolCount, 16);
      assert.deepEqual(
        lazyOut.urls.filter((u) => /(?:mcp-server-selftest|ci-report|audit-tokens|dsaf-hook|audit-runtime|audit-pipeline|doctor|recon|audit-figma-diff|fix-floor|generate-personas|audit-design-md|audit-adoption|ds-manifest|classify-visual-diff)\.mjs$/i.test(u)),
        []
      );

      const ndjsonBatch = [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "dsaf_audit", arguments: { target: w4Dir } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
      ].join("\n") + "\n";
      // R14-agent-6: a tool call runs in a worker, so the ping and tools/list sent after it are answered while it runs.
      const ndRun = spawnSync(process.execPath, [mcpServerFile], { input: ndjsonBatch, encoding: "utf8", cwd: w4Dir });
      assert.equal(ndRun.status, 0);
      const ndOut = ndRun.stdout.trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(ndOut.map((m) => m.id), [1, 3, 4, 2], "R14-agent-6: replies that need no tool are not queued behind a running call");
      assert.equal(ndOut[3].result.isError, false, ndOut[3].result.content[0].text);
      assert.equal(ndRun.stderr, "", "R14-agent-6: the tool worker prints nothing");

      const clReqs = [
        { jsonrpc: "2.0", id: 11, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "dsaf_ds_manifest", arguments: { target: w4Dir, format: "dense" } } },
        { jsonrpc: "2.0", id: 13, method: "ping" },
      ].map((r) => { const b = JSON.stringify(r); return `Content-Length: ${Buffer.byteLength(b, "utf8")}\r\n\r\n${b}`; }).join("");
      const clRun = spawnSync(process.execPath, [mcpServerFile], { input: clReqs, encoding: "utf8", cwd: w4Dir });
      assert.equal(clRun.status, 0);
      const clOut = [];
      createFrameReader((m) => clOut.push(m))(clRun.stdout);
      assert.deepEqual(clOut.map((m) => m.id), [11, 13, 12]);
      assert.equal(clOut[2].result.isError, false, clOut[2].result.content[0].text);

      // Wave 5 + Wave 7 + Wave 8 + R2 + R4 + R8-R12 regressions
      const dmA = join(w4Dir, "A_DESIGN.md"), dmB = join(w4Dir, "B_DESIGN.md");
      writeFileSync(dmA, "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n  primary: \"#1d4ed8\"\n---\n# Spec A\n");
      writeFileSync(dmB, "---\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#cbd5e1\"\n  primary: \"#1d4ed8\"\n---\n# Spec B\n");
      assert.match(JSON.parse((await dispatch({ jsonrpc: "2.0", id: 6010, method: "tools/call", params: { name: "dsaf_design_md_export", arguments: { target: dmA, exportFormat: "tailwind-v4" } } })).result.content[0].text).content, /@theme \{/);
      assert.equal(JSON.parse((await dispatch({ jsonrpc: "2.0", id: 6011, method: "tools/call", params: { name: "dsaf_design_md_diff", arguments: { base: dmA, head: dmB } } })).result.content[0].text).regression, true);

      const inspJsonRes = await dispatch({
        jsonrpc: "2.0",
        id: 7010,
        method: "tools/call",
        params: {
          name: "dsaf_inspect",
          arguments: {
            selector: "#save",
            interactive: true,
            sample: { found: true, tag: "button", id: "save", role: "button", accessibleName: "Save", bbox: { left: 0, top: 0, width: 88, height: 44 }, fontSizePx: 16, lineHeightPx: 24, fgRgb: [255, 255, 255], bgRgb: [29, 78, 216], isInteractive: true, focusable: true },
          },
        },
      });
      const parsedInsp = JSON.parse(inspJsonRes.result.content[0].text);
      assert.equal(parsedInsp.schema, "dsaf-inspect/1");
      assert.equal(parsedInsp.interactiveOverlayInjected, undefined);
      assert.equal(Object.hasOwn(TOOL_DEFINITIONS.find((t) => t.name === "dsaf_inspect").inputSchema.properties, "interactive"), false);
      // R13: a failed inspect child reaches the client without Playwright's call log, ANSI codes or the open-page list.
      assert.equal(
        sanitizeInspectErr('page.goto: net::ERR_FAILED at http://127.0.0.1/\\x0aCall log:\\x0a\\x1b[2m  - navigating to "http://127.0.0.1/"\\x1b[22m\\x0a'),
        "page.goto: net::ERR_FAILED at http://127.0.0.1/"
      );
      assert.equal(sanitizeInspectErr("ERROR: page.goto: net::ERR_FAILED\nCall log:\n\u001b[2m  - nav\u001b[22m\n"), "ERROR: page.goto: net::ERR_FAILED");
      assert.equal(sanitizeInspectErr("\u001b[31mNo CDP page matched --target 'x'. Open pages: https://bank.example"), "No CDP page matched --target 'x'.");
      assert.equal(sanitizeInspectErr("plain \\x1b[1mbold\\x1b[0m"), "plain bold");

      // R10-R11-R12 regressions
      const r10Mcp = join(scratch, "r10-mcp-sec");
      const r10Repo = join(r10Mcp, "repo");
      const r10OutDir = join(r10Mcp, "outside");
      mkdirSync(join(r10Repo, ".git"), { recursive: true });
      mkdirSync(join(r10Repo, "src"), { recursive: true });
      mkdirSync(r10OutDir, { recursive: true });
      writeFileSync(join(r10Repo, "package.json"), JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts" }));
      writeFileSync(join(r10Repo, "registry.json"), JSON.stringify({ items: [] }));
      writeFileSync(join(r10Repo, "src/a.css"), ".a { color: #ff00aa; }\n");
      writeFileSync(join(r10Repo, "dsaf.config.json"), JSON.stringify({ profile: "strict", locked: ["profile", "failOnUnanalysed"], failOnUnanalysed: false }));
      const sameProfileCfg = join(r10Repo, "same-profile.json");
      writeFileSync(sameProfileCfg, JSON.stringify({ profile: "strict" }));
      const laxCfg = join(r10Repo, "lax.config.json");
      writeFileSync(laxCfg, JSON.stringify({ profile: "wcag22-aa" }));
      const extCfg = join(r10OutDir, "ext.config.json");
      writeFileSync(extCfg, JSON.stringify({ profile: "wcag22-aa" }));

      assert.equal((await dispatch({ jsonrpc: "2.0", id: 7211, method: "tools/call", params: { name: "dsaf_audit", arguments: { target: r10Repo, configPath: laxCfg } } })).result.isError, true);
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 7212, method: "tools/call", params: { name: "dsaf_tokens", arguments: { target: r10Repo, configPath: extCfg } } })).result.isError, true);
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 7213, method: "tools/call", params: { name: "dsaf_inspect", arguments: { target: ["file://", "/etc/hosts"].join("") } } })).result.isError, true);
      for (const badHost of ["[::ffff:169.254.169.254]", "[0:0:0:0:0:ffff:169.254.169.254]", "[::ffff:100.100.100.200]", "[::169.254.169.254]", "[fd00:ec2::254]", "[2001::a9fe:a9fe]", "[64:ff9b::1:169.254.169.254]", "[100::1]", "[2001:db8::1]", "198.18.0.1", "192.88.99.1", "10.0.0.1", "0.0.0.0"]) {
        assert.equal((await dispatch({ jsonrpc: "2.0", id: 7214, method: "tools/call", params: { name: "dsaf_inspect", arguments: { target: `http://${badHost}/latest/meta-data/` } } })).result.isError, true, `must reject ${badHost}`);
      }
      // R8-19: canonicalize standalone IPv4 (octal/hex/int/short) & reject leading-zero octets in IPv4-mapped IPv6 tails
      for (const badRawHost of [
        "012.0.0.1",
        "0251.0376.0251.0376",
        "0xa9fea9fe",
        "2852039166",
        "10.1",
        "192.168.1",
        "0",
        "[::ffff:0177.0.0.1]",
        "[::ffff:012.0.0.1]",
        "[::ffff:0251.0376.0251.0376]",
        "[::ffff:08.08.08.08]",
        "[::00.0.0.1]",
        "[64:ff9b::010.0.0.1]",
      ]) {
        assert.equal(isDisallowedInspectHost(badRawHost), true, `R8-19: isDisallowedInspectHost must reject ${badRawHost}`);
      }
      for (const okRawHost of ["8.8.8.8", "127.0.0.1", "[::1]", "[::ffff:8.8.8.8]", "example.com"]) {
        assert.equal(isDisallowedInspectHost(okRawHost), false, `R8-19 control: isDisallowedInspectHost must allow ${okRawHost}`);
      }
      for (const badTarget of ["http://012.0.0.1/", "http://0xa9fea9fe/", "http://[::ffff:0177.0.0.1]/"]) {
        assert.equal((await dispatch({ jsonrpc: "2.0", id: 7214, method: "tools/call", params: { name: "dsaf_inspect", arguments: { target: badTarget } } })).result.isError, true, `R8-19 dispatch: must reject ${badTarget}`);
      }
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 7214, method: "tools/call", params: { name: "dsaf_inspect", arguments: { cdp: "http://169.254.169.254/latest/meta-data/", selector: "body" } } })).result.isError, true);

      const hookSubDir = join(r10Repo, "src");
      const mcpHookJson = JSON.parse((await dispatch({ jsonrpc: "2.0", id: 7218, method: "tools/call", params: { name: "dsaf_hook_check", arguments: { target: hookSubDir, tier: "all" } } })).result.content[0].text);
      assert.equal(mcpHookJson.schema, "dsaf-hook/1");
      assert.equal(mcpHookJson.target, "src");

      const figTargetDir = join(r10Repo, "fig-cwd-test");
      mkdirSync(join(figTargetDir, "src"), { recursive: true });
      writeFileSync(join(figTargetDir, "src/a.css"), ".a { color: #ff00aa; }\n");
      writeFileSync(join(figTargetDir, "figma.json"), JSON.stringify({ variables: { a: { name: "tok-a", resolvedType: "COLOR", valuesByMode: { "1:0": { r: 1, g: 0, b: 0, a: 1 } } } } }));
      writeFileSync(join(r10OutDir, "figma.json"), JSON.stringify({ variables: { x: { name: "ext-1", resolvedType: "COLOR", valuesByMode: { "1:0": { r: 1, g: 0, b: 0, a: 1 } } }, y: { name: "ext-2", resolvedType: "COLOR", valuesByMode: { "1:0": { r: 0, g: 1, b: 0, a: 1 } } } } }));
      const prevCwd = process.cwd();
      process.chdir(r10OutDir);
      try {
        const mcpFigRes = await dispatch({ jsonrpc: "2.0", id: 7219, method: "tools/call", params: { name: "dsaf_audit", arguments: { target: figTargetDir, figmaPath: "figma.json" } } });
        assert.equal(mcpFigRes.result.isError, false);
        assert.equal(JSON.parse(mcpFigRes.result.content[0].text).figmaDiff.summary.figmaVariables, 1);
      } finally {
        process.chdir(prevCwd);
      }

      // R12-SEC-H3: explicit configPath matching locked value must preserve workspaceCfg.locked against profile override
      assert.equal(
        (await dispatch({ jsonrpc: "2.0", id: 7220, method: "tools/call", params: { name: "dsaf_audit", arguments: { target: r10Repo, configPath: sameProfileCfg, profile: "wcag22-aa" } } })).result.isError,
        true,
        "R12-SEC-H3: explicit configPath without 'locked' must not unlock workspace profile"
      );

      // R12-SEC-H4: dsaf_design_md* must refuse escaping rootDir: "/"
      const r12DmRepo = join(scratch, "r12-dm-sec");
      mkdirSync(join(r12DmRepo, ".git"), { recursive: true });
      const r12OutsideDm = join(scratch, "r12-outside-DESIGN.md");
      writeFileSync(r12OutsideDm, "---\nname: Outside\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n---\n# Outside\n");
      symlinkSync(r12OutsideDm, join(r12DmRepo, "DESIGN.md"));
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 7221, method: "tools/call", params: { name: "dsaf_design_md", arguments: { target: r12DmRepo, rootDir: "/" } } })).result.isError, true, "R12-SEC-H4: rootDir '/' must fail containment");
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 7222, method: "tools/call", params: { name: "dsaf_design_md_export", arguments: { target: join(r12DmRepo, "DESIGN.md"), rootDir: "/" } } })).result.isError, true, "R12-SEC-H4: dsaf_design_md_export rootDir '/' must fail containment");
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 7223, method: "tools/call", params: { name: "dsaf_design_md_diff", arguments: { base: dmA, head: join(r12DmRepo, "DESIGN.md"), rootDir: "/" } } })).result.isError, true, "R12-SEC-H4: dsaf_design_md_diff rootDir '/' must fail containment");

      // R14-SEC-L1/L3: Teredo/NAT64 SSRF blocks + directory-symlink ceiling tightening in dsaf_design_md*
      for (const badHost of ["http://[2001::a9fe:a9fe]/", "http://[64:ff9b:1::808:808]/"]) {
        const badInsp = await dispatch({ jsonrpc: "2.0", id: 7228, method: "tools/call", params: { name: "dsaf_inspect", arguments: { target: badHost } } });
        assert.equal(badInsp.result.isError, true, `R14-SEC-L1: dsaf_inspect must reject ${badHost}`);
      }
      const r14OutSymDir = join(scratch, "r14-outside-dm-dir");
      mkdirSync(r14OutSymDir, { recursive: true });
      writeFileSync(join(r14OutSymDir, "DESIGN.md"), "---\nname: OutsideDir\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n---\n# OutsideDir\n");
      const r14SymInRepo = join(r12DmRepo, "sym-dm-sub");
      symlinkSync(r14OutSymDir, r14SymInRepo);
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 7229, method: "tools/call", params: { name: "dsaf_design_md", arguments: { target: r14SymInRepo } } })).result.isError, true, "R14-SEC-L3: dsaf_design_md must reject symlinked subdir escaping git root");
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 7230, method: "tools/call", params: { name: "dsaf_design_md_diff", arguments: { base: dmA, head: join(r14SymInRepo, "DESIGN.md") } } })).result.isError, true, "R14-SEC-L3: dsaf_design_md_diff must reject regular DESIGN.md inside symlinked subdir");

      // R15-SEC-L2: external dir with its own .git behind symlink must still be refused
      const r15ExtGitDir = join(scratch, "r15-ext-git-dm");
      mkdirSync(join(r15ExtGitDir, ".git"), { recursive: true });
      writeFileSync(join(r15ExtGitDir, "DESIGN.md"), "---\nname: ExtGit\ncolors:\n  canvas: \"#ffffff\"\n  ink: \"#0f172a\"\n---\n# ExtGit\n");
      const r15HostDir = join(scratch, "r15-host-dir");
      mkdirSync(r15HostDir, { recursive: true });
      const r15SymExtGit = join(r15HostDir, "ext-git-link");
      symlinkSync(r15ExtGitDir, r15SymExtGit);
      assert.equal(
        (await dispatch({ jsonrpc: "2.0", id: 7231, method: "tools/call", params: { name: "dsaf_design_md", arguments: { target: r15SymExtGit } } })).result.isError,
        true,
        "R15-SEC-L2: dsaf_design_md must reject symlinked external dir containing its own .git"
      );

      // R12-ENG-M1/M2: dsaf_hook_check honors config.failOnUnanalysed & failOnUnanalysed lock
      const emptyHookDir = join(scratch, "r12-empty-hook");
      mkdirSync(emptyHookDir, { recursive: true });
      writeFileSync(join(emptyHookDir, "notes.txt"), "hello\n");
      writeFileSync(join(emptyHookDir, "dsaf.config.json"), JSON.stringify({ failOnUnanalysed: true, locked: ["failOnUnanalysed"] }));
      const emptyHookRes = JSON.parse((await dispatch({ jsonrpc: "2.0", id: 7224, method: "tools/call", params: { name: "dsaf_hook_check", arguments: { target: emptyHookDir } } })).result.content[0].text);
      assert.equal(emptyHookRes.coverageStatus, "no_files");
      assert.equal(emptyHookRes.passed, false, "R12-ENG-M1: dsaf_hook_check must honor config.failOnUnanalysed");
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 7225, method: "tools/call", params: { name: "dsaf_hook_check", arguments: { target: emptyHookDir, failOnUnanalysed: false } } })).result.isError, true, "R12-ENG-M2: locked failOnUnanalysed must reject conflict");

      // gateVendored: findings in a vendored or generated file are at Finish unless the tool asks to gate them.
      const vendMcpDir = join(scratch, "mcp-vendored");
      mkdirSync(vendMcpDir, { recursive: true });
      writeFileSync(join(vendMcpDir, "Gen.tsx"), '// Auto-generated by build-icons. Do not edit.\nexport const G = () => <img src="g.png" />;\n');
      const mcpCall = async (id, name, args) => JSON.parse((await dispatch({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })).result.content[0].text);
      // A marker alone leaves the Floor finding at Floor; the project's config vouches for it with trustVendoredMarkers.
      const vendPlain = await mcpCall(7231, "dsaf_hook_check", { target: vendMcpDir });
      assert.deepEqual([vendPlain.passed, vendPlain.files.vendored[0].floorKept], [false, 1]);
      assert.equal((await mcpCall(7232, "dsaf_audit", { target: vendMcpDir })).ciGate.floor, 1);
      writeFileSync(join(vendMcpDir, "dsaf.config.json"), JSON.stringify({ trustVendoredMarkers: true }));
      const vendHook = await mcpCall(7226, "dsaf_hook_check", { target: vendMcpDir });
      assert.equal(vendHook.passed, true);
      assert.equal(vendHook.files.vendored[0].marker, "do-not-edit");
      const vendHookGated = await mcpCall(7227, "dsaf_hook_check", { target: vendMcpDir, gateVendored: true });
      assert.equal(vendHookGated.passed, false);
      const vendAudit = await mcpCall(7228, "dsaf_audit", { target: vendMcpDir });
      assert.deepEqual([vendAudit.ciGate.floor, vendAudit.files.vendoredFindingsCount], [0, 1]);
      assert.equal((await mcpCall(7229, "dsaf_audit", { target: vendMcpDir, gateVendored: true })).ciGate.floor, 1);
      assert.equal((await dispatch({ jsonrpc: "2.0", id: 7230, method: "tools/call", params: { name: "dsaf_hook_check", arguments: { target: vendMcpDir, gateVendored: "yes" } } })).result.isError, true);

      // R12-SEC-L11: writeStdout must not leak error listeners across >15 calls
      const baselineErrListeners = process.stdout.listenerCount("error");
      for (let wi = 0; wi < 16; wi++) await writeStdout("");
      assert.equal(process.stdout.listenerCount("error"), baselineErrListeners, "R12-SEC-L11: writeStdout must clean up error listener");

      const r12DoctorHome = join(scratch, "r12-doc-home");
      mkdirSync(r12DoctorHome, { recursive: true });
      writeFileSync(join(r12DoctorHome, ".claude.json"), JSON.stringify({ mcpServers: { dsaf: { command: "node", args: [join(scratch, "missing-pkg", "bin", "dsaf.mjs"), "mcp"] } } }));
      const prevHomeEnv = process.env.HOME;
      const prevUserProfileEnv = process.env.USERPROFILE;
      process.env.HOME = r12DoctorHome;
      process.env.USERPROFILE = r12DoctorHome;
      try {
        const docHomeRes = JSON.parse((await dispatch({ jsonrpc: "2.0", id: 7226, method: "tools/call", params: { name: "dsaf_doctor", arguments: { target: r10Repo, offline: true } } })).result.content[0].text);
        assert.ok(docHomeRes.checks.some((c) => c.id === "mcp_entry"), "R12-ENG-L8: dsaf_doctor must forward home to runDoctor");
      } finally {
        if (prevHomeEnv === undefined) delete process.env.HOME;
        else process.env.HOME = prevHomeEnv;
        if (prevUserProfileEnv === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevUserProfileEnv;
      }

      // R10-ENG-H3/M5/DOC-H3
      const r10AdoptionRepo = join(scratch, "r10-ad-mcp");
      mkdirSync(r10AdoptionRepo, { recursive: true });
      writeFileSync(join(r10AdoptionRepo, "package.json"), JSON.stringify({ name: "@acme/ui", exports: "./src/index.ts" }));
      writeFileSync(join(r10AdoptionRepo, "registry.json"), JSON.stringify({ items: [] }));
      writeFileSync(join(r10AdoptionRepo, "offreg.config.json"), JSON.stringify({ profile: "strict", rules: { "dsaf/registry-schema-invalid": "off" } }));
      const mcpAdopt = await dispatch({ jsonrpc: "2.0", id: 7215, method: "tools/call", params: { name: "dsaf_adoption", arguments: { target: r10AdoptionRepo, configPath: join(r10AdoptionRepo, "offreg.config.json") } } });
      assert.equal(mcpAdopt.result.isError, false);
      assert.equal(JSON.parse(mcpAdopt.result.content[0].text).passed, true);

      const mcpDocLock = await dispatch({ jsonrpc: "2.0", id: 7216, method: "tools/call", params: { name: "dsaf_doctor", arguments: { target: r10Repo, offline: true, profile: "wcag22-aa" } } });
      assert.equal(mcpDocLock.result.isError, true);

      const mcpAudJson = JSON.parse((await dispatch({ jsonrpc: "2.0", id: 7217, method: "tools/call", params: { name: "dsaf_audit", arguments: { target: r10Repo } } })).result.content[0].text);
      assert.equal(mcpAudJson.target, ".");
      assert.equal(mcpAudJson.tokens.target, ".");

      // R15-ENG-M3: single-file & scoped dense MCP calls must not leak secret machine root path
      const r15DenseSecret = join(scratch, "r15-mcp-secret-root");
      mkdirSync(join(r15DenseSecret, "packages/web/src"), { recursive: true });
      writeFileSync(join(r15DenseSecret, "package.json"), JSON.stringify({ name: "@acme/app", private: true }));
      writeFileSync(join(r15DenseSecret, "packages/web/src/a.css"), ".a { color: #123456; }\n");
      const r15DenseSingleAd = (await dispatch({ jsonrpc: "2.0", id: 7232, method: "tools/call", params: { name: "dsaf_adoption", arguments: { target: join(r15DenseSecret, "packages/web/src/a.css"), format: "dense" } } })).result.content[0].text;
      assert.match(r15DenseSingleAd, /\|target=a\.css/);
      assert.equal(r15DenseSingleAd.includes(r15DenseSecret), false, "R15-ENG-M3: dsaf_adoption single-file dense output must not leak machine path");
      const r15DenseSingleTok = (await dispatch({ jsonrpc: "2.0", id: 7233, method: "tools/call", params: { name: "dsaf_tokens", arguments: { target: join(r15DenseSecret, "packages/web/src/a.css"), format: "dense" } } })).result.content[0].text;
      assert.equal(r15DenseSingleTok.includes(r15DenseSecret), false, "R15-ENG-M3: dsaf_tokens single-file dense output must not leak machine path");
      const r15DenseScopedAd = (await dispatch({ jsonrpc: "2.0", id: 7234, method: "tools/call", params: { name: "dsaf_adoption", arguments: { target: r15DenseSecret, scope: "packages/web", format: "dense" } } })).result.content[0].text;
      assert.match(r15DenseScopedAd, /\|target=r15-mcp-secret-root/);
      assert.equal(r15DenseScopedAd.includes(r15DenseSecret), false, "R15-ENG-M3: dsaf_adoption scoped dense output must not leak machine path");

      // R15-ENG-M2: locked ["profile"] with profile unset allows default MCP calls and rejects explicit profile
      const r15McpLock = join(scratch, "r15-mcp-lock-unset");
      mkdirSync(r15McpLock, { recursive: true });
      writeFileSync(join(r15McpLock, "dsaf.config.json"), JSON.stringify({ locked: ["profile"] }));
      writeFileSync(join(r15McpLock, "a.css"), ".a { color: inherit; }\n");
      for (const toolName of ["dsaf_hook_check", "dsaf_audit", "dsaf_fix_preview", "dsaf_doctor"]) {
        const defCall = await dispatch({
          jsonrpc: "2.0",
          id: 7240,
          method: "tools/call",
          params: { name: toolName, arguments: { target: r15McpLock, ...(toolName === "dsaf_doctor" ? { offline: true } : {}) } },
        });
        assert.equal(defCall.result.isError, false, `R15-ENG-M2: ${toolName} default call must succeed with locked unset profile: ${defCall.result.content[0]?.text}`);
        const expCall = await dispatch({
          jsonrpc: "2.0",
          id: 7241,
          method: "tools/call",
          params: { name: toolName, arguments: { target: r15McpLock, profile: "wcag22-aa", ...(toolName === "dsaf_doctor" ? { offline: true } : {}) } },
        });
        assert.equal(expCall.result.isError, true, `R15-ENG-M2: ${toolName} explicit profile must fail with locked unset profile`);
      }

      // R16-ENG-M3: dsaf_hook_check with tier="floor" + reportUnusedIgnores=true preserves dsaf/unused-ignore (both failOn="finish" & profile="wcag22-aa")
      const r16McpUnusedDir = join(scratch, "r16-mcp-unused");
      mkdirSync(r16McpUnusedDir, { recursive: true });
      const r16McpUnusedCss = join(r16McpUnusedDir, "stale.css");
      writeFileSync(r16McpUnusedCss, "/* dsaf-ignore dsaf/hardcoded-color -- stale reflex waiver */\n.ok { color: inherit; }\n");
      const r16HookRes = await dispatch({
        jsonrpc: "2.0",
        id: 7242,
        method: "tools/call",
        params: { name: "dsaf_hook_check", arguments: { target: r16McpUnusedCss, tier: "floor", failOn: "finish", reportUnusedIgnores: true } },
      });
      assert.equal(r16HookRes.result.isError, false);
      const r16HookJson = JSON.parse(r16HookRes.result.content[0].text);
      assert.equal(r16HookJson.passed, false, "R16-ENG-M3: unused-ignore must fail when failOn='finish'");
      assert.equal(
        r16HookJson.findings.some((f) => f.ruleId === "dsaf/unused-ignore"),
        true,
        "R16-ENG-M3: dsaf_hook_check tier='floor' + failOn='finish' + reportUnusedIgnores=true must keep dsaf/unused-ignore"
      );
      const r16HookWcagRes = await dispatch({
        jsonrpc: "2.0",
        id: 7243,
        method: "tools/call",
        params: { name: "dsaf_hook_check", arguments: { target: r16McpUnusedCss, tier: "floor", profile: "wcag22-aa", reportUnusedIgnores: true } },
      });
      assert.equal(r16HookWcagRes.result.isError, false);
      const r16HookWcagJson = JSON.parse(r16HookWcagRes.result.content[0].text);
      assert.equal(
        r16HookWcagJson.findings.some((f) => f.ruleId === "dsaf/unused-ignore"),
        true,
        "R16-ENG-M3: dsaf_hook_check tier='floor' + profile='wcag22-aa' + reportUnusedIgnores=true must keep dsaf/unused-ignore"
      );

      // R17-ENG-H1 + R17-ENG-M1: dsaf_hook_check tier="floor" + profile="strict" + failOnUnusedIgnores=true
      // must catch stale Reflex dsaf-ignore AND preserve dsaf/waiver-malformed in findings/active
      const r17McpUnusedDir = join(scratch, "r17-mcp-unused");
      mkdirSync(r17McpUnusedDir, { recursive: true });
      const r17StaleReflexCss = join(r17McpUnusedDir, "stale-reflex.css");
      writeFileSync(r17StaleReflexCss, "/* dsaf-ignore dsaf/no-transition-all -- stale reflex directive */\n.ok { color: var(--ink); }\n");
      const r17HookUnusedRes = await dispatch({
        jsonrpc: "2.0",
        id: 7244,
        method: "tools/call",
        params: { name: "dsaf_hook_check", arguments: { target: r17StaleReflexCss, tier: "floor", profile: "strict", failOnUnusedIgnores: true } },
      });
      assert.equal(r17HookUnusedRes.result.isError, false);
      const r17HookUnusedJson = JSON.parse(r17HookUnusedRes.result.content[0].text);
      assert.equal(r17HookUnusedJson.passed, false, "R17-ENG-H1: stale Reflex dsaf-ignore must fail failOnUnusedIgnores even at tier='floor'");
      assert.equal(r17HookUnusedJson.findings.some((f) => f.ruleId === "dsaf/unused-ignore"), true);

      const r17MalformedCss = join(r17McpUnusedDir, "malformed.css");
      writeFileSync(r17MalformedCss, "/* dsaf-ignore dsaf/no-such-rule -- typo rule */\n.ok { color: var(--ink); }\n");
      const r17HookMalformedRes = await dispatch({
        jsonrpc: "2.0",
        id: 7245,
        method: "tools/call",
        params: { name: "dsaf_hook_check", arguments: { target: r17MalformedCss, tier: "floor", profile: "strict", failOnUnusedIgnores: true } },
      });
      assert.equal(r17HookMalformedRes.result.isError, false);
      const r17HookMalformedJson = JSON.parse(r17HookMalformedRes.result.content[0].text);
      assert.equal(r17HookMalformedJson.passed, false, "R17-ENG-M1: unknown-rule dsaf/waiver-malformed must fail failOnUnusedIgnores at tier='floor'");
      assert.equal(
        r17HookMalformedJson.findings.some((f) => f.ruleId === "dsaf/waiver-malformed"),
        true,
        "R17-ENG-M1: dsaf_hook_check must preserve dsaf/waiver-malformed in findings/active when listTier !== analysisTier"
      );

      // R18-ENG-H1: dsaf_hook_check with tier="floor" + reportUnusedIgnores=true must align counts with listed findings
      const r18ReflexOnlyCss = join(r17McpUnusedDir, "reflex-only.css");
      writeFileSync(r18ReflexOnlyCss, ".card { color: #ff00aa; }\n");
      const r18HookCountsRes = await dispatch({
        jsonrpc: "2.0",
        id: 7246,
        method: "tools/call",
        params: { name: "dsaf_hook_check", arguments: { target: r18ReflexOnlyCss, tier: "floor", profile: "strict", reportUnusedIgnores: true } },
      });
      assert.equal(r18HookCountsRes.result.isError, false);
      const r18HookCountsJson = JSON.parse(r18HookCountsRes.result.content[0].text);
      assert.equal(r18HookCountsJson.passed, true);
      assert.equal(r18HookCountsJson.findings.length, 0);
      assert.equal(r18HookCountsJson.counts.reflex, 0, "R18-ENG-H1: counts.reflex must not leak filtered-out Reflex findings");

      // R19-ENG-M2: dsaf_hook_check tier="floor" + profile="strict" + reportUnusedIgnores=true must align waived/counts.waived/waivers.waived
      const r19WaivedCss = join(r17McpUnusedDir, "waived-reflex.css");
      writeFileSync(r19WaivedCss, "/* dsaf-ignore dsaf/hardcoded-color -- intentional brand swatch tint */\n.swatch { color: #ff00aa; }\n");
      const r19HookWaivedRes = await dispatch({
        jsonrpc: "2.0",
        id: 7247,
        method: "tools/call",
        params: { name: "dsaf_hook_check", arguments: { target: r19WaivedCss, tier: "floor", profile: "strict", reportUnusedIgnores: true } },
      });
      assert.equal(r19HookWaivedRes.result.isError, false);
      const r19HookWaivedJson = JSON.parse(r19HookWaivedRes.result.content[0].text);
      assert.equal(r19HookWaivedJson.passed, true);
      assert.equal(r19HookWaivedJson.waived.length, 0, "R19-ENG-M2: MCP tier='floor' must not leak waived Reflex findings");
      assert.equal(r19HookWaivedJson.counts.waived, 0, "R19-ENG-M2: MCP tier='floor' counts.waived must be 0");
      assert.equal(r19HookWaivedJson.waivers.waived, 0, "R19-ENG-M2: MCP tier='floor' waivers.waived must be 0");
      assert.equal(r19HookWaivedJson.unusedIgnores.length, 0, "R19-ENG-M2: active Reflex ignore must not appear in unusedIgnores");

      // R20-ENG-M1: inline-waived dsaf/no-transition-all demoted by default wcag22-aa profile must align with reflex tier, not floor
      const r20DemotedTransCss = join(r17McpUnusedDir, "waived-trans.css");
      writeFileSync(
        r20DemotedTransCss,
        "/* dsaf-ignore dsaf/no-transition-all -- intentional smooth drawer reveal */\n.drawer { transition: all 0.2s ease; }\n"
      );
      const r20AtFloor = await dispatch({
        jsonrpc: "2.0",
        id: 7248,
        method: "tools/call",
        params: { name: "dsaf_hook_check", arguments: { target: r20DemotedTransCss, tier: "floor", profile: "wcag22-aa", reportUnusedIgnores: true } },
      });
      assert.equal(r20AtFloor.result.isError, false);
      const r20AtFloorJson = JSON.parse(r20AtFloor.result.content[0].text);
      assert.equal(r20AtFloorJson.waived.length, 0, "R20-ENG-M1: wcag22-aa demoted transition-all waiver must not appear under tier='floor'");
      assert.equal(r20AtFloorJson.counts.waived, 0, "R20-ENG-M1: counts.waived must be 0 under tier='floor'");
      assert.equal(r20AtFloorJson.waivers.waived, 0, "R20-ENG-M1: waivers.waived must be 0 under tier='floor'");

      const r20AtReflex = await dispatch({
        jsonrpc: "2.0",
        id: 7249,
        method: "tools/call",
        params: { name: "dsaf_hook_check", arguments: { target: r20DemotedTransCss, tier: "reflex", profile: "wcag22-aa", reportUnusedIgnores: true } },
      });
      assert.equal(r20AtReflex.result.isError, false);
      const r20AtReflexJson = JSON.parse(r20AtReflex.result.content[0].text);
      assert.equal(r20AtReflexJson.waived.length, 1, "R20-ENG-M1: wcag22-aa demoted transition-all waiver must appear under tier='reflex'");
      assert.equal(r20AtReflexJson.waived[0].tier, "reflex");
      assert.equal(r20AtReflexJson.counts.waived, 1);
    }
  });

  await section("r-07", async () => {
    // R-07: dsaf_tokens vendored demotion updates ciFindings.counts & works with scope
    {
      const vendRepo = join(scratch, "r07-vendored");
      mkdirSync(join(vendRepo, "sub"), { recursive: true });
      writeFileSync(join(vendRepo, "sub/gen.css"), "/* @generated */\n.a { color: #ff00aa; }\n", "utf8");
      const r07NoScope = await dispatch({
        jsonrpc: "2.0",
        id: 8001,
        method: "tools/call",
        params: { name: "dsaf_tokens", arguments: { target: vendRepo, profile: "strict" } },
      });
      assert.equal(r07NoScope.result.isError, false);
      const r07NoScopeJson = JSON.parse(r07NoScope.result.content[0].text);
      assert.equal(r07NoScopeJson.ciFindings.counts.reflex, 0, "R-07: demoted vendored finding must update ciFindings.counts.reflex");
      assert.ok(r07NoScopeJson.ciFindings.counts.finish >= 1, "R-07: demoted vendored finding must increment ciFindings.counts.finish");

      const r07WithScope = await dispatch({
        jsonrpc: "2.0",
        id: 8002,
        method: "tools/call",
        params: { name: "dsaf_tokens", arguments: { target: vendRepo, scope: "sub", profile: "strict" } },
      });
      assert.equal(r07WithScope.result.isError, false);
      const r07WithScopeJson = JSON.parse(r07WithScope.result.content[0].text);
      assert.equal(r07WithScopeJson.ciFindings.counts.reflex, 0, "R-07: scoped dsaf_tokens must demote vendored files without double-prefixing scope");
      assert.ok(r07WithScopeJson.ciFindings.active.every((f) => f.tier === "finish"));

      // R2-09: dsaf_tokens must respect gateVendored: true and keep vendored findings at Reflex
      const r209Gated = await dispatch({
        jsonrpc: "2.0",
        id: 8003,
        method: "tools/call",
        params: { name: "dsaf_tokens", arguments: { target: vendRepo, profile: "strict", gateVendored: true } },
      });
      assert.equal(r209Gated.result.isError, false);
      const r209GatedJson = JSON.parse(r209Gated.result.content[0].text);
      assert.ok(r209GatedJson.ciFindings.counts.reflex >= 1, "R2-09: gateVendored:true must keep vendored finding at reflex");
      assert.equal(r209GatedJson.ciFindings.counts.finish, 0, "R2-09: gateVendored:true must not demote vendored finding to finish");
    }
  });

  await section("r-08", async () => {
    // R-08 & R-31: stdio EPIPE does not crash, and stdin EOF flushes trailing NDJSON or reports truncated Content-Length
    {
      const epipeExitCode = await new Promise((resolveExit, rejectExit) => {
        const child = spawn(process.execPath, [mcpServerFile], { stdio: ["pipe", "pipe", "pipe"] });
        child.on("error", rejectExit);
        child.on("close", (code) => resolveExit(code));
        child.stdout.destroy();
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
        child.stdin.end();
      });
      assert.equal(epipeExitCode, 0, "R-08: destroyed stdout (EPIPE) must exit cleanly with 0");

      const eofNdjson = spawnSync(process.execPath, [mcpServerFile], {
        input: JSON.stringify({ jsonrpc: "2.0", id: 91, method: "ping" }),
        encoding: "utf8",
      });
      assert.equal(eofNdjson.status, 0);
      assert.equal(JSON.parse(eofNdjson.stdout.trim()).id, 91, "R-31: unterminated NDJSON on EOF must still dispatch");

      const eofTrunc = spawnSync(process.execPath, [mcpServerFile], {
        input: 'Content-Length: 100\r\n\r\n{"jsonrpc":"2.0"',
        encoding: "utf8",
      });
      assert.equal(eofTrunc.status, 0);
      assert.match(eofTrunc.stdout, /"-32700"|code":-32700/, "R-31: truncated Content-Length frame on EOF must emit -32700");
    }
  });

  await section("r-15", async () => {
    // R-15, R-18: dsaf_inspect Windows path handling, ancestor symlink check, and strict parameter validation
    {
      const r15Dir = join(scratch, "r15-inspect");
      const r15Outside = join(scratch, "r15-outside");
      mkdirSync(r15Dir, { recursive: true });
      mkdirSync(r15Outside, { recursive: true });
      writeFileSync(join(r15Outside, "sec.html"), "<!doctype html><html><body>hi</body></html>", "utf8");
      symlinkSync(r15Outside, join(r15Dir, "symdir"));

      const symAncRes = await dispatch({
        jsonrpc: "2.0",
        id: 8010,
        method: "tools/call",
        params: { name: "dsaf_inspect", arguments: { target: join(r15Dir, "symdir/sec.html") } },
      });
      assert.equal(symAncRes.result.isError, true, "R-15: dsaf_inspect must reject symlinked ancestor directory");
      assert.match(symAncRes.result.content[0].text, /symlink/i);

      const winPathRes = await dispatch({
        jsonrpc: "2.0",
        id: 8011,
        method: "tools/call",
        params: { name: "dsaf_inspect", arguments: { target: "C:\\project\\index.html" } },
      });
      assert.equal(winPathRes.result.isError, true);
      assert.doesNotMatch(winPathRes.result.content[0].text, /disallowed URL scheme 'c:'/, "R-15: Windows drive path must not be treated as URL scheme");

      const cdpOnlyRes = await dispatch({
        jsonrpc: "2.0",
        id: 8012,
        method: "tools/call",
        params: { name: "dsaf_inspect", arguments: { cdp: "9222" } },
      });
      assert.equal(cdpOnlyRes.result.isError, true);

      const badSampleRes = await dispatch({
        jsonrpc: "2.0",
        id: 8013,
        method: "tools/call",
        params: { name: "dsaf_inspect", arguments: { target: "http://169.254.169.254/", sample: "bad-string" } },
      });
      assert.equal(badSampleRes.result.isError, true);
      assert.match(badSampleRes.result.content[0].text, /'sample' must be an object/);

      const badPatchSampleRes = await dispatch({
        jsonrpc: "2.0",
        id: 8014,
        method: "tools/call",
        params: { name: "dsaf_inspect", arguments: { sample: { found: false }, patchSample: "bad-string" } },
      });
      assert.equal(badPatchSampleRes.result.isError, true);
      assert.match(badPatchSampleRes.result.content[0].text, /'patchSample' must be an object/);

      const badUrlRes = await dispatch({
        jsonrpc: "2.0",
        id: 8015,
        method: "tools/call",
        params: { name: "dsaf_inspect", arguments: { target: join(r15Outside, "sec.html"), url: "   " } },
      });
      assert.equal(badUrlRes.result.isError, true);
      assert.match(badUrlRes.result.content[0].text, /'url' must not be empty/);
    }
  });

  await section("r-16", async () => {
    // R-16: dsaf_design_md_diff preserves per-repo containment roots & emits portable baseFile/headFile
    {
      const rA = join(scratch, "r16-repo-a");
      const rB = join(scratch, "r16-repo-b");
      mkdirSync(join(rA, ".git"), { recursive: true });
      mkdirSync(join(rA, "sub"), { recursive: true });
      mkdirSync(join(rB, ".git"), { recursive: true });
      writeFileSync(join(rA, "README.md"), "# Root README\n", "utf8");
      const dmBody = (extra) => [
        "# Design System",
        "",
        "## Color Palette",
        "",
        "- **Background** (`#ffffff`) — Canvas",
        "- **Primary Ink** (`#111827`) — Primary text",
        extra ? `- **Accent** (\`#1d4ed8\`) — Accent` : "",
        "",
        "## Links",
        "",
        extra ? "- [Root](../README.md)" : "- Local doc",
        "",
      ].join("\n");
      writeFileSync(join(rA, "sub/DESIGN.md"), dmBody(true), "utf8");
      writeFileSync(join(rB, "DESIGN.md"), dmBody(false), "utf8");

      const dmDiffRes = await dispatch({
        jsonrpc: "2.0",
        id: 8020,
        method: "tools/call",
        params: { name: "dsaf_design_md_diff", arguments: { base: join(rA, "sub/DESIGN.md"), head: join(rB, "DESIGN.md") } },
      });
      assert.equal(dmDiffRes.result.isError, false, dmDiffRes.result.content[0].text);
      const dmDiffJson = JSON.parse(dmDiffRes.result.content[0].text);
      assert.equal(dmDiffJson.findingsDelta.floorDelta, 0, "R-16: cross-repo relative link inside repoA must not cause false Floor finding");
      assert.equal(dmDiffJson.baseFile, "sub/DESIGN.md", "R-16: baseFile must be repo-relative");
      assert.equal(dmDiffJson.headFile, "DESIGN.md", "R-16: headFile must be repo-relative");
    }
  });

  await section("r-17", async () => {
    // R-17: createFrameReader handles many small chunks linearly without O(N^2) Buffer.concat
    {
      const bigChunks = [];
      const bigMsg = JSON.stringify({ jsonrpc: "2.0", id: 777, method: "ping", params: { pad: "x".repeat(2_000_000) } }) + "\n";
      const bigBuf = Buffer.from(bigMsg, "utf8");
      for (let off = 0; off < bigBuf.length; off += 512) {
        bigChunks.push(bigBuf.subarray(off, Math.min(bigBuf.length, off + 512)));
      }
      const received = [];
      const fastReader = createFrameReader((m) => received.push(m), (e) => { throw e; });
      const t0 = performance.now();
      for (const c of bigChunks) fastReader(c);
      assert.ok(performance.now() - t0 < budgetMs(1500), "R-17: ~4000 x 512B chunks must decode in < 1500ms");
      assert.equal(received.length, 1);
      assert.equal(received[0].id, 777);
    }
  });

  await section("r-19", async () => {
    // R-19 & R-30: dsCss empty comma-segment rejected uniformly & assertNoSymlinkSegments checks realRoot
    {
      const r19Dir = join(scratch, "r19-dscss");
      mkdirSync(r19Dir, { recursive: true });
      writeFileSync(join(r19Dir, "ok.css"), ".a { color: var(--fg); }\n", "utf8");
      for (const toolName of ["dsaf_doctor", "dsaf_hook_check", "dsaf_audit", "dsaf_fix_preview"]) {
        const res = await dispatch({
          jsonrpc: "2.0",
          id: 8030,
          method: "tools/call",
          params: { name: toolName, arguments: { target: r19Dir, dsCss: [","], ...(toolName === "dsaf_doctor" ? { offline: true } : {}) } },
        });
        assert.equal(res.result.isError, true, `R-19: ${toolName} must reject dsCss: [","]`);
      }

      const r30Real = join(scratch, "r30-real");
      const r30Link = join(scratch, "r30-link");
      mkdirSync(join(r30Real, "real-sub"), { recursive: true });
      writeFileSync(join(r30Real, "real-sub/ds.css"), ":root { --ink: #111827; }\n", "utf8");
      symlinkSync(r30Real, r30Link);
      symlinkSync(join(r30Real, "real-sub"), join(r30Real, "sym-sub"));
      const r30Res = await dispatch({
        jsonrpc: "2.0",
        id: 8031,
        method: "tools/call",
        params: { name: "dsaf_hook_check", arguments: { target: r30Link, dsCss: [join(r30Real, "sym-sub/ds.css")] } },
      });
      assert.equal(r30Res.result.isError, true, "R-30: internal symlink under realRoot must be caught even when target is symlinked workspace root");
      assert.match(r30Res.result.content[0].text, /symlink/i);
    }
  });

  await section("r2-02", async () => {
    // R2-02: resolveMcpGatePolicy syncs customRules for loadWaivers across all 6 gate-policy tools and isolates repos
    {
      const r202A = join(scratch, "r202-repo-a");
      const r202B = join(scratch, "r202-repo-b");
      mkdirSync(join(r202A, ".dsaf"), { recursive: true });
      mkdirSync(join(r202A, "src"), { recursive: true });
      mkdirSync(join(r202B, ".dsaf"), { recursive: true });
      mkdirSync(join(r202B, "src"), { recursive: true });
      writeFileSync(join(r202A, "package.json"), '{"name":"r202-a"}\n', "utf8");
      writeFileSync(join(r202B, "package.json"), '{"name":"r202-b"}\n', "utf8");
      writeFileSync(
        join(r202A, "dsaf.config.json"),
        JSON.stringify({
          customRules: [
            {
              id: "custom/no-red-color",
              message: "Literal red is banned.",
              level: "warn",
              declaration: { property: "color", value: "red" },
            },
          ],
        }),
        "utf8"
      );
      const waiverDoc = JSON.stringify({
        waivers: [
          {
            rule: "custom/no-red-color",
            files: ["src/**"],
            owner: "@design-sys",
            reason: "Legacy gradient migration scheduled in Q3 cleanup",
          },
        ],
      });
      writeFileSync(join(r202A, ".dsaf/waivers.json"), waiverDoc, "utf8");
      writeFileSync(join(r202B, ".dsaf/waivers.json"), waiverDoc, "utf8");
      writeFileSync(join(r202A, "src/card.css"), ".card { color: red; }\n", "utf8");
      writeFileSync(join(r202B, "src/card.css"), ".card { color: red; }\n", "utf8");

      for (const [toolName, extraArgs] of [
        ["dsaf_hook_check", { tier: "all" }],
        ["dsaf_tokens", {}],
        ["dsaf_doctor", { offline: true }],
        ["dsaf_audit", {}],
        ["dsaf_fix_preview", {}],
        ["dsaf_adoption", {}],
      ]) {
        const resA = await dispatch({
          jsonrpc: "2.0",
          id: 8040,
          method: "tools/call",
          params: { name: toolName, arguments: { target: r202A, ...extraArgs } },
        });
        assert.equal(resA.result.isError, false, `R2-02: ${toolName} on repoA with custom rule waiver must succeed: ${resA.result.content[0].text}`);
      }

      const resB = await dispatch({
        jsonrpc: "2.0",
        id: 8041,
        method: "tools/call",
        params: { name: "dsaf_hook_check", arguments: { target: r202B } },
      });
      assert.equal(resB.result.isError, true, "R2-02: repoB without customRules must not accept repoA's stale custom/no-red-color");
      assert.match(resB.result.content[0].text, /unknown rule id "custom\/no-red-color"/i);
    }
  });

  await section("r2-11", async () => {
    // R2-11 & R2-17: installMcpConfig validates npx-prefix dir in dryRun and CLI install escapes control chars
    {
      const r211NpxDir = join(scratch, "_npx", "pkg", "bin");
      mkdirSync(r211NpxDir, { recursive: true });
      const r211NpxBin = join(r211NpxDir, "dsaf.mjs");
      writeFileSync(r211NpxBin, "#!/usr/bin/env node\n", "utf8");

      const r211BadHome = join(scratch, "r211-bad-home");
      mkdirSync(join(r211BadHome, ".dsaf"), { recursive: true });
      writeFileSync(join(r211BadHome, ".dsaf", "npx"), "not-a-dir", "utf8");
      assert.throws(
        () => installMcpConfig({ agent: "claude", scope: "user", home: r211BadHome, dryRun: true, dsafBin: r211NpxBin }),
        /Refusing unsafe npx --prefix directory/i,
        "R2-11: dryRun installMcpConfig must still validate npx --prefix directory"
      );

      const r211GoodHome = join(scratch, "r211-good-home");
      mkdirSync(r211GoodHome, { recursive: true });
      const dryGood = installMcpConfig({ agent: "claude", scope: "user", home: r211GoodHome, dryRun: true, dsafBin: r211NpxBin });
      assert.equal(dryGood[0].launch, "npx-prefix");
      assert.equal(existsSync(join(r211GoodHome, ".dsaf", "npx")), false, "R2-11 control: dryRun must not create .dsaf/npx");

      const r217Dir = join(scratch, "r217-bad\x1b[31m\n::error::pwn");
      const r217Res = spawnSync(process.execPath, [mcpServerFile, "install", "--dir", r217Dir, "--dry-run"], { encoding: "utf8" });
      assert.equal(r217Res.status, 0, `R2-17: install --dry-run failed: ${r217Res.stderr}`);
      assert.equal(r217Res.stdout.includes("\x1b["), false, "R2-17: stdout must escape ANSI ESC sequences");
      assert.equal(r217Res.stdout.includes("\n::error::pwn"), false, "R2-17: stdout must escape embedded newlines");
      assert.ok(r217Res.stdout.includes("\\x1b[31m\\x0a::error::pwn"), `R2-17: expected escaped path in stdout: ${r217Res.stdout}`);

      // R3-16: ensureSafePrefixDir refuses symlinked .dsaf even when .dsaf/npx already exists
      const r316Out = join(scratch, "r316-out");
      mkdirSync(join(r316Out, "npx"), { recursive: true });
      const r316SymHome = join(scratch, "r316-sym-home");
      mkdirSync(r316SymHome, { recursive: true });
      symlinkSync(r316Out, join(r316SymHome, ".dsaf"), process.platform === "win32" ? "junction" : "dir");
      assert.throws(
        () => installMcpConfig({ agent: "claude", scope: "user", home: r316SymHome, dryRun: true, dsafBin: r211NpxBin }),
        /Refusing symlinked parent for npx --prefix directory/i,
        "R3-16: symlinked .dsaf with pre-existing npx subdir must be refused"
      );
      const r316RealHome = join(scratch, "r316-real-home");
      mkdirSync(join(r316RealHome, ".dsaf", "npx"), { recursive: true });
      const r316Ok = installMcpConfig({ agent: "claude", scope: "user", home: r316RealHome, dryRun: true, dsafBin: r211NpxBin });
      assert.equal(r316Ok[0].launch, "npx-prefix", "R3-16 control: real .dsaf/npx directory must succeed");
    }
  });

  await section("r3-05", async () => {
    // R3-05, R3-06, R3-07: scoped root customRules waiver merge, scoped configPath containment/locks, and dsaf_doctor malformed waivers
    {
      // R3-05
      const r305Repo = join(scratch, "r305-repo");
      mkdirSync(join(r305Repo, "src"), { recursive: true });
      mkdirSync(join(r305Repo, ".dsaf"), { recursive: true });
      writeFileSync(
        join(r305Repo, "dsaf.config.json"),
        JSON.stringify({ customRules: [{ id: "custom/no-ml", level: "warn", declaration: { property: "margin-left" }, message: "No ml" }] }),
        "utf8"
      );
      writeFileSync(join(r305Repo, "src/dsaf.config.json"), JSON.stringify({ ignores: ["ignored.css"] }), "utf8");
      writeFileSync(join(r305Repo, "src/app.css"), ".a { color: #112233; }\n", "utf8");
      writeFileSync(
        join(r305Repo, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "custom/no-ml", files: ["src/**"], owner: "eng", reason: "Scoped custom rule waiver" }] }),
        "utf8"
      );
      for (const [toolName, extraArgs] of [
        ["dsaf_tokens", {}],
        ["dsaf_audit", {}],
        ["dsaf_doctor", { offline: true }],
        ["dsaf_adoption", {}],
      ]) {
        const res = await dispatch({
          jsonrpc: "2.0",
          id: 8050,
          method: "tools/call",
          params: { name: toolName, arguments: { target: r305Repo, scope: "src", ...extraArgs } },
        });
        assert.equal(res.result.isError, false, `R3-05: ${toolName} with scope + root customRules waiver failed: ${res.result.content[0].text}`);
      }
      const r305Bad = join(scratch, "r305-bad");
      mkdirSync(join(r305Bad, "src"), { recursive: true });
      mkdirSync(join(r305Bad, ".dsaf"), { recursive: true });
      writeFileSync(join(r305Bad, "src/app.css"), ".a { color: #112233; }\n", "utf8");
      writeFileSync(
        join(r305Bad, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "custom/not-defined", files: ["src/**"], owner: "eng", reason: "Unknown custom rule waiver" }] }),
        "utf8"
      );
      const r305BadRes = await dispatch({
        jsonrpc: "2.0",
        id: 8051,
        method: "tools/call",
        params: { name: "dsaf_tokens", arguments: { target: r305Bad, scope: "src" } },
      });
      assert.equal(r305BadRes.result.isError, true, "R3-05 control: undeclared custom rule in waiver must still fail");
      assert.match(r305BadRes.result.content[0].text, /unknown rule id "custom\/not-defined"/i);

      // R3-06
      const r306Repo = join(scratch, "r306-repo");
      mkdirSync(join(r306Repo, "apps/web"), { recursive: true });
      writeFileSync(join(r306Repo, "apps/web/a.css"), ".a { color: #ff00aa; }\n", "utf8");
      writeFileSync(join(r306Repo, "custom.config.json"), JSON.stringify({ profile: "strict" }), "utf8");
      const r306Pass = await dispatch({
        jsonrpc: "2.0",
        id: 8052,
        method: "tools/call",
        params: { name: "dsaf_tokens", arguments: { target: r306Repo, scope: "apps/web", configPath: "custom.config.json" } },
      });
      assert.equal(r306Pass.result.isError, false, `R3-06: non-git scope + root configPath must pass: ${r306Pass.result.content[0].text}`);

      writeFileSync(join(scratch, "r306-outside.config.json"), JSON.stringify({ profile: "strict" }), "utf8");
      const r306Outside = await dispatch({
        jsonrpc: "2.0",
        id: 8053,
        method: "tools/call",
        params: { name: "dsaf_tokens", arguments: { target: r306Repo, scope: "apps/web", configPath: "../r306-outside.config.json" } },
      });
      assert.equal(r306Outside.result.isError, true, "R3-06 control: configPath outside target root must still be rejected");
      assert.match(r306Outside.result.content[0].text, /outside repository root/i);

      const r306Locked = join(scratch, "r306-locked");
      mkdirSync(join(r306Locked, "apps/web"), { recursive: true });
      writeFileSync(join(r306Locked, "apps/web/a.css"), ".a { color: #ff00aa; }\n", "utf8");
      writeFileSync(join(r306Locked, "dsaf.config.json"), JSON.stringify({ profile: "strict", locked: ["profile"] }), "utf8");
      writeFileSync(join(r306Locked, "bad.config.json"), JSON.stringify({ profile: "wcag22-aa" }), "utf8");
      const r306LockRes = await dispatch({
        jsonrpc: "2.0",
        id: 8054,
        method: "tools/call",
        params: { name: "dsaf_tokens", arguments: { target: r306Locked, scope: "apps/web", configPath: "bad.config.json" } },
      });
      assert.equal(r306LockRes.result.isError, true, "R3-06 control: explicit config lowering locked profile must be rejected");
      assert.match(r306LockRes.result.content[0].text, /"profile" is locked/i);

      // R3-07
      const r307Dir = join(scratch, "r307-bad-waivers");
      mkdirSync(join(r307Dir, ".dsaf"), { recursive: true });
      writeFileSync(join(r307Dir, "a.css"), ".a { color: #112233; }\n", "utf8");
      writeFileSync(join(r307Dir, ".dsaf/waivers.json"), "{broken", "utf8");
      const r307DocRes = await dispatch({
        jsonrpc: "2.0",
        id: 8055,
        method: "tools/call",
        params: { name: "dsaf_doctor", arguments: { target: r307Dir, offline: true } },
      });
      assert.equal(r307DocRes.result.isError, false, `R3-07: dsaf_doctor must return report on malformed waivers: ${r307DocRes.result.content[0].text}`);
      const r307DocJson = JSON.parse(r307DocRes.result.content[0].text);
      assert.equal(r307DocJson.schema, "dsaf-doctor/1");
      assert.equal(r307DocJson.checks.find((c) => c.id === "waiver_and_floor_hygiene")?.status, "ACTION");

      const r307TokRes = await dispatch({
        jsonrpc: "2.0",
        id: 8056,
        method: "tools/call",
        params: { name: "dsaf_tokens", arguments: { target: r307Dir } },
      });
      assert.equal(r307TokRes.result.isError, true, "R3-07 control: non-doctor tools must still fail on malformed waivers");
    }
  });

  await section("r5-18", async () => {
    // R5-18: UTF-8 BOM JSON support in dsaf_figma_diff (figma/runtime) and findStaleMcpConfigs
    {
      const r518Dir = join(scratch, "r518-bom-mcp");
      mkdirSync(join(r518Dir, ".codex"), { recursive: true });
      writeFileSync(join(r518Dir, "tokens.css"), ":root { --color-brand: #1d4ed8; }\n", "utf8");
      writeFileSync(
        join(r518Dir, "figma.json"),
        `\uFEFF${JSON.stringify({ variables: { "color/brand": { resolvedType: "COLOR", valuesByMode: { light: { r: 0.114, g: 0.306, b: 0.847, a: 1 } } } } })}`,
        "utf8"
      );
      writeFileSync(
        join(r518Dir, "runtime.json"),
        `\uFEFF${JSON.stringify({ files: [{ tokens: { "--color-brand": "#1d4ed8" } }] })}`,
        "utf8"
      );
      const figRes = await dispatch({
        jsonrpc: "2.0",
        id: 8057,
        method: "tools/call",
        params: {
          name: "dsaf_figma_diff",
          arguments: { tokens: join(r518Dir, "tokens.css"), figma: join(r518Dir, "figma.json"), runtime: join(r518Dir, "runtime.json") },
        },
      });
      assert.equal(figRes.result.isError, false, `R5-18: dsaf_figma_diff must accept BOM figma/runtime JSON: ${figRes.result.content[0].text}`);

      writeFileSync(join(r518Dir, "bad-figma.json"), "\uFEFF{not-json", "utf8");
      const figBad = await dispatch({
        jsonrpc: "2.0",
        id: 8058,
        method: "tools/call",
        params: { name: "dsaf_figma_diff", arguments: { tokens: join(r518Dir, "tokens.css"), figma: join(r518Dir, "bad-figma.json") } },
      });
      assert.equal(figBad.result.isError, true, "R5-18 control: malformed BOM JSON must still reject");

      const { findStaleMcpConfigs } = await import("./mcp-server.mjs");
      writeFileSync(
        join(r518Dir, ".codex/mcp.json"),
        `\uFEFF${JSON.stringify({ mcpServers: { dsaf: { command: "npx", args: ["-y", "@cyberskill/dsaf", "mcp"] } } })}`,
        "utf8"
      );
      const staleBom = findStaleMcpConfigs({ agent: "codex", scope: "project", cwd: r518Dir });
      assert.equal(staleBom.length, 1, "R5-18: findStaleMcpConfigs must parse UTF-8 BOM .codex/mcp.json");

      // R9-12: UTF-16LE/BE BOM & binary NUL rejection across dsaf_figma_diff, findStaleMcpConfigs, and installMcpConfig
      const toUtf16LeBom = (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
      const toUtf16BeBom = (s) => {
        const le = Buffer.from(s, "utf16le");
        le.swap16();
        return Buffer.concat([Buffer.from([0xfe, 0xff]), le]);
      };
      const figmaPayload = JSON.stringify({ variables: { "color/brand": { resolvedType: "COLOR", valuesByMode: { light: { r: 0.114, g: 0.306, b: 0.847, a: 1 } } } } });
      const rtPayload = JSON.stringify({ files: [{ tokens: { "--color-brand": "#1d4ed8" } }] });
      writeFileSync(join(r518Dir, "figma-u16le.json"), toUtf16LeBom(figmaPayload));
      writeFileSync(join(r518Dir, "runtime-u16be.json"), toUtf16BeBom(rtPayload));
      const figU16Res = await dispatch({
        jsonrpc: "2.0",
        id: 8059,
        method: "tools/call",
        params: {
          name: "dsaf_figma_diff",
          arguments: { tokens: join(r518Dir, "tokens.css"), figma: join(r518Dir, "figma-u16le.json"), runtime: join(r518Dir, "runtime-u16be.json") },
        },
      });
      assert.equal(figU16Res.result.isError, false, `R9-12: dsaf_figma_diff must accept UTF-16LE/BE BOM JSON: ${figU16Res.result.content[0].text}`);

      writeFileSync(join(r518Dir, "figma-bin.json"), Buffer.from([0x00, 0x01, 0x02, 0x00, 0x7b, 0x00, 0x03]));
      const figBinRes = await dispatch({
        jsonrpc: "2.0",
        id: 80590,
        method: "tools/call",
        params: { name: "dsaf_figma_diff", arguments: { tokens: join(r518Dir, "tokens.css"), figma: join(r518Dir, "figma-bin.json") } },
      });
      assert.equal(figBinRes.result.isError, true, "R9-12 control: binary figma JSON must reject cleanly");
      assert.match(figBinRes.result.content[0].text, /NUL bytes/i);

      const r912StaleDir = join(scratch, "r912-stale-u16");
      mkdirSync(join(r912StaleDir, ".codex"), { recursive: true });
      mkdirSync(join(r912StaleDir, ".agent"), { recursive: true });
      const stalePayload = JSON.stringify({ mcpServers: { dsaf: { command: "npx", args: ["-y", "@cyberskill/dsaf", "mcp"] } } });
      writeFileSync(join(r912StaleDir, ".codex/mcp.json"), toUtf16LeBom(stalePayload));
      writeFileSync(join(r912StaleDir, ".agent/mcp.json"), toUtf16BeBom(stalePayload));
      const staleU16 = findStaleMcpConfigs({ agent: "codex,antigravity", scope: "project", cwd: r912StaleDir });
      assert.equal(staleU16.length, 2, "R9-12: findStaleMcpConfigs must parse UTF-16LE/BE BOM stale configs");

      writeFileSync(join(r912StaleDir, ".codex/mcp.json"), Buffer.from([0x00, 0x01, 0x02, 0x00, 0x7b, 0x00, 0x03]));
      const staleBin = findStaleMcpConfigs({ agent: "codex", scope: "project", cwd: r912StaleDir });
      assert.equal(staleBin.length, 0, "R9-12 control: binary stale config skips cleanly");

      const r912InstallDir = join(scratch, "r912-install-u16");
      mkdirSync(join(r912InstallDir, ".codex"), { recursive: true });
      writeFileSync(join(r912InstallDir, ".mcp.json"), toUtf16LeBom(JSON.stringify({ mcpServers: { other: { command: "echo", args: ["ok"] } } })));
      writeFileSync(join(r912InstallDir, ".codex/config.toml"), toUtf16BeBom('model = "gpt-5"\n'));
      const { installMcpConfig: installMcpCfg } = await import("./mcp-server.mjs");
      installMcpCfg({ agent: "claude,codex", scope: "project", cwd: r912InstallDir, dryRun: false });
      const mergedMcp = JSON.parse(readFileSync(join(r912InstallDir, ".mcp.json"), "utf8"));
      assert.ok(mergedMcp.mcpServers.other && mergedMcp.mcpServers.dsaf, "R9-12: installMcpConfig must merge UTF-16LE .mcp.json cleanly");
      assert.match(readFileSync(join(r912InstallDir, ".codex/config.toml"), "utf8"), /\[mcp_servers\.dsaf\]/, "R9-12: installMcpConfig must merge UTF-16BE config.toml cleanly");

      writeFileSync(join(r912InstallDir, ".mcp.json"), Buffer.from([0x00, 0x01, 0x02, 0x00, 0x7b, 0x00, 0x03]));
      assert.throws(
        () => installMcpCfg({ agent: "claude", scope: "project", cwd: r912InstallDir, dryRun: false }),
        /binary|NUL/i,
        "R9-12 control: installMcpConfig rejects binary .mcp.json cleanly"
      );
    }
  });

  await section("r6-01", async () => {
    // R6-01: resolveMcpGatePolicy uses collectWaiverCustomRules for monorepo root + scoped subpackage customRules
    {
      const r601Repo = join(scratch, "r601-monorepo");
      mkdirSync(join(r601Repo, ".git"), { recursive: true });
      mkdirSync(join(r601Repo, ".dsaf"), { recursive: true });
      mkdirSync(join(r601Repo, "packages/web/src"), { recursive: true });
      mkdirSync(join(r601Repo, "packages/web/.dsaf"), { recursive: true });
      writeFileSync(
        join(r601Repo, "dsaf.config.json"),
        JSON.stringify({ customRules: [{ id: "custom/no-ml", level: "warn", declaration: { property: "margin-left" }, message: "No ml" }] }),
        "utf8"
      );
      writeFileSync(join(r601Repo, "alt.config.json"), JSON.stringify({ ignores: ["dist/**"] }), "utf8");
      writeFileSync(
        join(r601Repo, "packages/web/dsaf.config.json"),
        JSON.stringify({
          ignores: ["dist/**"],
          customRules: [{ id: "custom/sub-rule", level: "warn", declaration: { property: "border-radius" }, message: "No radius" }],
        }),
        "utf8"
      );
      writeFileSync(join(r601Repo, "packages/web/src/a.css"), ".a { margin-left: 4px; }\n", "utf8");
      writeFileSync(
        join(r601Repo, ".dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "custom/no-ml", files: ["packages/web/**"], owner: "eng", reason: "Monorepo root custom rule waiver" }] }),
        "utf8"
      );
      for (const [toolName, extraArgs] of [
        ["dsaf_tokens", {}],
        ["dsaf_hook_check", {}],
        ["dsaf_audit", {}],
        ["dsaf_fix_preview", {}],
        ["dsaf_adoption", {}],
      ]) {
        const res = await dispatch({
          jsonrpc: "2.0",
          id: 8060,
          method: "tools/call",
          params: { name: toolName, arguments: { target: join(r601Repo, "packages/web"), ...extraArgs } },
        });
        assert.equal(res.result.isError, false, `R6-01: ${toolName} on monorepo subpackage must inherit root customRules: ${res.result.content[0].text}`);
      }

      // Scoped configPath (alt.config.json without customRules) still validates subpackage waivers using subpackage customRules
      writeFileSync(
        join(r601Repo, "packages/web/.dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "custom/sub-rule", files: ["src/**"], owner: "eng", reason: "Subpackage custom rule waiver" }] }),
        "utf8"
      );
      const scopedAltRes = await dispatch({
        jsonrpc: "2.0",
        id: 8061,
        method: "tools/call",
        params: { name: "dsaf_tokens", arguments: { target: r601Repo, scope: "packages/web", configPath: "alt.config.json" } },
      });
      assert.equal(
        scopedAltRes.result.isError,
        false,
        `R6-01: dsaf_tokens with scope + explicit configPath must collect subpackage customRules: ${scopedAltRes.result.content[0].text}`
      );

      // Control: undeclared custom rule in subpackage waiver still fails
      writeFileSync(
        join(r601Repo, "packages/web/.dsaf/waivers.json"),
        JSON.stringify({ waivers: [{ rule: "custom/unknown-r601", files: ["src/**"], owner: "eng", reason: "Undeclared rule control" }] }),
        "utf8"
      );
      const unknownCtrl = await dispatch({
        jsonrpc: "2.0",
        id: 8062,
        method: "tools/call",
        params: { name: "dsaf_tokens", arguments: { target: join(r601Repo, "packages/web") } },
      });
      assert.equal(unknownCtrl.result.isError, true, "R6-01 control: unknown custom rule must still reject");
      assert.match(unknownCtrl.result.content[0].text, /unknown rule id "custom\/unknown-r601"/i);
    }
  });

  await section("r6-19", async () => {
    // R6-19: createFrameReader strips UTF-8 BOM from Content-Length bodies and handles >16KB chunked BOM-prefixed NDJSON
    {
      const bomMsgs = [];
      const bomErrs = [];
      const bomReader = createFrameReader(
        (msg, mode) => bomMsgs.push({ msg, mode }),
        (err, mode) => bomErrs.push({ err, mode })
      );

      // 1. Content-Length body with UTF-8 BOM
      const clPayload = Buffer.from(`\uFEFF${JSON.stringify({ jsonrpc: "2.0", id: 9001, method: "ping" })}`, "utf8");
      bomReader(Buffer.concat([Buffer.from(`Content-Length: ${clPayload.length}\r\n\r\n`, "utf8"), clPayload]));
      assert.equal(bomErrs.length, 0, `R6-19 Content-Length BOM unexpected errors: ${bomErrs.map((e) => e.err.message).join("; ")}`);
      assert.equal(bomMsgs.length, 1);
      assert.equal(bomMsgs[0].mode, "content-length");
      assert.equal(bomMsgs[0].msg.id, 9001);

      // 2. Chunked NDJSON > 16 KiB starting with UTF-8 BOM
      bomMsgs.length = 0;
      const ndReader = createFrameReader(
        (msg, mode) => bomMsgs.push({ msg, mode }),
        (err, mode) => bomErrs.push({ err, mode })
      );
      ndReader(Buffer.from(`\uFEFF{"jsonrpc":"2.0","id":9002,"method":"ping","params":{"pad":"${"a".repeat(64)}`, "utf8"));
      ndReader(Buffer.from("b".repeat(20_000), "utf8"));
      ndReader(Buffer.from('"}}\n', "utf8"));
      assert.equal(bomErrs.length, 0, `R6-19 chunked BOM NDJSON unexpected errors: ${bomErrs.map((e) => e.err.message).join("; ")}`);
      assert.equal(bomMsgs.length, 1);
      assert.equal(bomMsgs[0].mode, "ndjson");
      assert.equal(bomMsgs[0].msg.id, 9002);
      assert.equal(bomMsgs[0].msg.params.pad.length, 20_064);

      // 3. Split BOM across chunks + flush without trailing newline
      bomMsgs.length = 0;
      ndReader(Buffer.from([0xef, 0xbb]));
      ndReader(Buffer.from([0xbf, 0x7b]));
      ndReader(Buffer.from(`"jsonrpc":"2.0","id":9003,"method":"ping","params":{"pad":"${"c".repeat(18_000)}"}}`, "utf8"));
      ndReader.flush();
      assert.equal(bomErrs.length, 0, `R6-19 split-BOM flush unexpected errors: ${bomErrs.map((e) => e.err.message).join("; ")}`);
      assert.equal(bomMsgs.length, 1);
      assert.equal(bomMsgs[0].mode, "ndjson");
      assert.equal(bomMsgs[0].msg.id, 9003);

      // 4. Control: BOM-prefixed non-JSON garbage > 16 KiB without newline still fails MAX_HEADER_BYTES
      const badReader = createFrameReader(
        () => {},
        (err, mode) => bomErrs.push({ err, mode })
      );
      badReader(Buffer.from(`\uFEFFnot-json-${"x".repeat(20_000)}`, "utf8"));
      assert.equal(bomErrs.length, 1, "R6-19 control: oversized BOM non-JSON must still emit error");
      assert.match(bomErrs[0].err.message, /Oversized malformed frame before delimiter/);

      // R7-17: BOM before Content-Length header detection (single & split chunks) and whitespace-before-BOM in Content-Length body
      const r717Msgs = [];
      const r717Errs = [];
      const r717Reader = createFrameReader(
        (msg, mode) => r717Msgs.push({ msg, mode }),
        (err, mode) => r717Errs.push({ err, mode })
      );
      r717Reader(Buffer.from("\uFEFFContent-Length: 2\r\n\r\n{}", "utf8"));
      r717Reader(Buffer.from([0xef, 0xbb]));
      r717Reader(Buffer.from([0xbf]));
      r717Reader(Buffer.from("Content-Length: 2\r\n\r\n{}", "utf8"));
      const wsBomBody = Buffer.from("  \uFEFF  {}", "utf8");
      r717Reader(Buffer.concat([Buffer.from(`Content-Length: ${wsBomBody.length}\r\n\r\n`, "utf8"), wsBomBody]));
      const bothBomBody = Buffer.from("\uFEFF{}", "utf8");
      r717Reader(Buffer.concat([Buffer.from(`\uFEFFContent-Length: ${bothBomBody.length}\r\n\r\n`, "utf8"), bothBomBody]));
      assert.equal(r717Errs.length, 0, `R7-17 unexpected errors: ${r717Errs.map((e) => e.err.message).join("; ")}`);
      assert.equal(r717Msgs.length, 4, "R7-17: all 4 BOM header/body Content-Length frames must parse");
      assert.ok(r717Msgs.every((m) => m.mode === "content-length" && typeof m.msg === "object" && m.msg !== null));

      const r717BadErrs = [];
      const r717BadReader = createFrameReader(
        () => {},
        (err, mode) => r717BadErrs.push({ err, mode })
      );
      r717BadReader(Buffer.from("\uFEFFContent-Length: 2\r\n\r\n{}", "utf8"));
      r717BadReader(Buffer.from("\uFEFFBadHeader: 1\r\n\r\n{}", "utf8"));
      assert.equal(r717BadErrs.length, 1, "R7-17 control: BOM before non-Content-Length header must still reject");
      assert.match(r717BadErrs[0].err.message, /Missing Content-Length header/);
    }
  });

  await section("r11-09", async () => {
    // R11-09: TOML parseValue depth guard prevents RangeError stack overflow on deeply nested arrays/inline tables
    {
      const { CodexTomlError, locateMcpServerTable, upsertMcpServerEntry } = await import("./mcp-server.mjs");
      const { runUpdate } = await import("./update.mjs");
      const deepArrToml = `deep = ${"[".repeat(15_000)}${"]".repeat(15_000)}\n`;
      const deepTblToml = `deep = ${"{ k = ".repeat(15_000)}1${" }".repeat(15_000)}\n`;
      const overDepthToml = `deep = ${"[".repeat(65)}1${"]".repeat(65)}\n`;
      const atDepthToml = `deep = ${"[".repeat(64)}1${"]".repeat(64)}\n`;

      for (const [label, badToml] of [
        ["15k-array", deepArrToml],
        ["15k-inline-table", deepTblToml],
        ["65-array", overDepthToml],
      ]) {
        assert.throws(
          () => locateMcpServerTable(badToml, "dsaf"),
          (err) => err instanceof CodexTomlError && /Maximum TOML nesting depth exceeded/i.test(err.message),
          `R11-09 (${label}): locateMcpServerTable must throw CodexTomlError instead of RangeError`
        );
        assert.throws(
          () => upsertMcpServerEntry(badToml, { command: "npx", args: [] }, "dsaf"),
          (err) => err instanceof CodexTomlError && /Maximum TOML nesting depth exceeded/i.test(err.message),
          `R11-09 (${label}): upsertMcpServerEntry must throw CodexTomlError`
        );
      }

      const r1109Proj = join(scratch, "r1109-deep-toml");
      const r1109Home = join(scratch, "r1109-home");
      mkdirSync(join(r1109Proj, ".codex"), { recursive: true });
      mkdirSync(r1109Home, { recursive: true });
      const r1109TomlPath = join(r1109Proj, ".codex/config.toml");
      writeFileSync(r1109TomlPath, deepArrToml, "utf8");
      assert.throws(
        () => installMcpConfig({ agent: "codex", scope: "project", cwd: r1109Proj, dryRun: false }),
        (err) => !(err instanceof RangeError) && /Refusing to edit[\s\S]*Maximum TOML nesting depth exceeded/i.test(err.message),
        "R11-09: installMcpConfig must fail cleanly instead of throwing RangeError"
      );
      assert.equal(readFileSync(r1109TomlPath, "utf8"), deepArrToml, "R11-09: rejected config.toml must remain untouched");

      const r1109Cache = join(scratch, "r1109-cache.json");
      const r1109Upd = await runUpdate(r1109Proj, { offline: true, scope: "project", home: r1109Home, check: true, cachePath: r1109Cache });
      const r1109Item = r1109Upd.mcpConfigs.find((m) => m.displayPath.replace(/\\/g, "/") === ".codex/config.toml");
      assert.equal(r1109Item?.status, "unreadable", "R11-09: runUpdate must mark deeply nested TOML as unreadable instead of throwing RangeError");
      assert.match(r1109Item?.fix || "", /Maximum TOML nesting depth exceeded/i);

      // Clean control: valid TOML at depth <= 64 parses and updates cleanly
      const locatedOk = locateMcpServerTable(atDepthToml, "dsaf");
      assert.equal(locatedOk.main, null, "R11-09 control: depth 64 array must parse cleanly");
      const cleanToml = `nested = [[1, 2], [3, 4]]\n[mcp_servers.dsaf]\ncommand = "npx"\nargs = ["-y", "@cyberskill/dsaf@2026.1.1", "mcp"]\n`;
      writeFileSync(r1109TomlPath, cleanToml, "utf8");
      const cleanUpd = await runUpdate(r1109Proj, { offline: true, scope: "project", home: r1109Home, check: true, cachePath: r1109Cache });
      assert.equal(cleanUpd.mcpConfigs.find((m) => m.displayPath.replace(/\\/g, "/") === ".codex/config.toml")?.status, "outdated");
      installMcpConfig({ agent: "codex", scope: "project", cwd: r1109Proj, dryRun: false });
      const updatedToml = readFileSync(r1109TomlPath, "utf8");
      assert.match(updatedToml, /^nested = \[\[1, 2\], \[3, 4\]\]/);
      assert.match(updatedToml, new RegExp(`@cyberskill/dsaf@${MCP_SERVER_VERSION.replaceAll(".", "\\.")}`));
    }
  });

  await section("r14-agent-1", async () => {
    // R14-agent-1: every path a tool call names must lie inside a workspace root (symlinks resolved).
    {
      const rootsBase = mkdtempSync(join(tmpdir(), "dsaf-mcp-roots-"));
      const savedRootsEnv = process.env.DSAF_MCP_ROOTS;
      delete process.env.DSAF_MCP_ROOTS;
      try {
        const proj = join(rootsBase, "proj");
        const other = join(rootsBase, "other");
        const home = join(rootsBase, "home");
        for (const d of [join(proj, "src"), other, join(home, "code/app/.git"), join(home, "code/app/src"), join(home, ".cfg/repo/.git"), join(home, "loose")]) mkdirSync(d, { recursive: true });
        writeFileSync(join(proj, "src/a.css"), ".a:focus { outline: none; }\n");
        writeFileSync(join(proj, "tokens.json"), JSON.stringify({ color: { ink: { $value: "#111111", $type: "color" } } }));
        writeFileSync(join(other, "secret.json"), JSON.stringify({ color: { secret: { $value: "#123456", $type: "color" } } }));
        writeFileSync(join(home, "code/app/src/a.css"), ".a { color: red; }\n");
        symlinkSync(other, join(proj, "link"));
        const call = async (d, name, args) => (await d({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result;
        const projRoots = resolveMcpRoots({ env: {}, cwd: proj, home });
        assert.deepEqual(projRoots, { roots: [canonPathSimple(proj)], source: "cwd" }, "R14-agent-1: the start directory is the root");
        const rooted = createMcpDispatcher({ roots: projRoots });
        assert.equal((await call(rooted, "dsaf_recon", { target: proj })).isError, false, "R14-agent-1: the root itself is allowed");
        assert.equal((await call(rooted, "dsaf_hook_check", { target: join(proj, "src/a.css") })).isError, false, "R14-agent-1: a file inside the root is allowed");
        const secret = join(other, "secret.json");
        const outside = [
          ["dsaf_recon", { target: other }, "target"],
          ["dsaf_recon", { target: join(proj, "..", "other") }, "target"],
          ["dsaf_recon", { target: join(proj, "link") }, "target"],
          ["dsaf_ds_manifest", { target: rootsBase }, "target"],
          ["dsaf_classify_diff", { target: other }, "target"],
          ["dsaf_inspect", { target: join(other, "page.html") }, "target"],
          ["dsaf_figma_diff", { tokens: secret, figma: secret }, "tokens"],
          ["dsaf_figma_diff", { tokens: join(proj, "tokens.json"), figma: secret }, "figma"],
          ["dsaf_figma_diff", { tokens: join(proj, "tokens.json"), runtime: secret }, "runtime"],
          ["dsaf_figma_diff", { tokens: join(proj, "tokens.json"), figma: join(proj, "tokens.json"), codeConnect: other }, "codeConnect"],
          ["dsaf_hook_check", { target: proj, dsCss: [join(other, "ds.css")] }, "dsCss"],
          ["dsaf_hook_check", { target: proj, configPath: join(other, "dsaf.config.json") }, "configPath"],
          ["dsaf_tokens", { target: proj, scope: "../other" }, "scope"],
          ["dsaf_audit", { target: proj, outDir: other }, "outDir"],
          ["dsaf_audit", { target: proj, outDir: "link/out" }, "outDir"],
          ["dsaf_audit", { target: proj, figmaPath: secret }, "figmaPath"],
          ["dsaf_audit", { target: proj, designMdPath: join(other, "DESIGN.md") }, "designMdPath"],
          ["dsaf_audit", { target: proj, findingBaselinePath: secret }, "findingBaselinePath"],
          ["dsaf_personas", { target: proj, customPath: secret }, "customPath"],
          ["dsaf_design_md", { target: proj, rootDir: other }, "rootDir"],
          ["dsaf_design_md_diff", { base: join(other, "A.md"), head: join(proj, "B.md") }, "base"],
          ["dsaf_design_md_diff", { base: join(proj, "A.md"), head: join(other, "B.md") }, "head"],
          ["dsaf_rules_for", { target: proj, paths: ["../other/a.css"] }, "paths"],
        ];
        for (const [name, args, label] of outside) {
          const res = await call(rooted, name, args);
          const text = res.content[0].text;
          assert.equal(res.isError, true, `R14-agent-1: ${name} must refuse '${label}' outside the root: ${text.slice(0, 200)}`);
          assert.ok(text.startsWith(`Parameter '${label}' is outside the workspace root (${canonPathSimple(proj)})`), `R14-agent-1: ${name} '${label}' names the root: ${text.slice(0, 200)}`);
          assert.match(text, /Set DSAF_MCP_ROOTS/, "R14-agent-1: the refusal names the override");
          assert.equal(text.includes("123456"), false, "R14-agent-1: nothing from the outside file is returned");
        }
        assert.equal(existsSync(join(other, "audit-summary.json")), false, "R14-agent-1: nothing was written outside the root");
        // A URL, a `cdp` tab filter and a `sample` are not paths.
        for (const args of [{ sample: { found: false } }, { target: "https://example.com/", sample: { found: false } }, { target: "http://169.254.169.254/" }]) {
          assert.doesNotMatch((await call(rooted, "dsaf_inspect", args)).content[0].text, /workspace root/, "R14-agent-1: dsaf_inspect non-path targets are not path-checked");
        }

        // DSAF_MCP_ROOTS beats the client's roots, which beat the start directory.
        const envRoots = resolveMcpRoots({ env: { DSAF_MCP_ROOTS: [other, " ", proj].join(delimiter) }, cwd: home, home, clientRoots: [home] });
        assert.deepEqual(envRoots, { roots: [canonPathSimple(other), canonPathSimple(proj)], source: "env" });
        assert.equal((await call(createMcpDispatcher({ roots: envRoots }), "dsaf_recon", { target: other })).isError, false);
        assert.deepEqual(resolveMcpRoots({ env: {}, cwd: proj, home, clientRoots: [other] }), { roots: [canonPathSimple(other)], source: "client" });
        assert.deepEqual(clientRootDirs({ roots: [{ uri: pathToFileURL(proj).href, name: "p" }, { uri: "https://example.com/x" }, { uri: 7 }, null] }), [proj], "R14-agent-1: only local file roots count");
        assert.deepEqual(clientRootDirs(null), []);

        // Started in the home directory or the filesystem root (desktop clients): that directory is not a root. Only git
        // repositories below home, under no hidden directory, can be read.
        for (const cwd of [home, parse(home).root]) {
          const info = resolveMcpRoots({ env: {}, cwd, home });
          assert.equal(info.source, "home-repos", `R14-agent-1: ${cwd} is not a workspace root`);
          assert.deepEqual(info.roots, []);
          const loose = createMcpDispatcher({ roots: info });
          assert.equal((await call(loose, "dsaf_recon", { target: join(home, "code/app") })).isError, false, "R14-agent-1: a git repository below home is allowed");
          assert.equal((await call(loose, "dsaf_hook_check", { target: join(home, "code/app/src/a.css") })).isError, false);
          for (const target of [home, join(home, "loose"), join(home, ".cfg/repo"), join(home, "code"), other, parse(home).root]) {
            const res = await call(loose, "dsaf_recon", { target });
            assert.equal(res.isError, true, `R14-agent-1: ${target} must be refused when the server has no project to anchor on`);
            assert.match(res.content[0].text, /only paths inside a git repository below the home directory .* Set DSAF_MCP_ROOTS/);
          }
        }
        assert.equal(resolveMcpRoots({ env: {}, cwd: parse(home).root, home: "" }).home, "", "R14-agent-1: no home directory, nothing allowed");

        // The client's roots arrive through `roots/list`, asked for once the client is initialized and again when they change.
        const sent = [];
        const viaClient = createMcpDispatcher({ send: (m) => sent.push(m) });
        await viaClient({ jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: { roots: { listChanged: true } } } });
        assert.equal(await viaClient({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
        assert.deepEqual(sent.map((m) => m.method), ["roots/list"], "R14-agent-1: a client that lists roots is asked for them");
        const pendingCall = call(viaClient, "dsaf_recon", { target: proj });
        assert.equal(await viaClient({ jsonrpc: "2.0", id: sent[0].id, result: { roots: [{ uri: pathToFileURL(proj).href }] } }), null, "R14-agent-1: the client's answer gets no reply");
        assert.equal((await pendingCall).isError, false, "R14-agent-1: a call waits for the roots and is allowed inside them");
        assert.match((await call(viaClient, "dsaf_recon", { target: other })).content[0].text, /outside the workspace root/);
        await viaClient({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
        assert.equal(sent.length, 2);
        await viaClient({ jsonrpc: "2.0", id: sent[1].id, result: { roots: [{ uri: pathToFileURL(other).href }] } });
        assert.equal((await call(viaClient, "dsaf_recon", { target: other })).isError, false, "R14-agent-1: changed roots apply");
        assert.equal((await call(viaClient, "dsaf_recon", { target: proj })).isError, true);
        // A client that answers after the wait (2 s) is still heard; a call cancelled while it waits never runs.
        await viaClient({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
        const waiting = viaClient({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "dsaf_recon", arguments: { target: other } } });
        await viaClient({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 77 } });
        assert.equal(await waiting, null, "R14-agent-6: a call cancelled while it waits for the roots gets no reply");
        await viaClient({ jsonrpc: "2.0", id: sent[2].id, result: { roots: [{ uri: pathToFileURL(proj).href }] } });
        assert.equal((await call(viaClient, "dsaf_recon", { target: proj })).isError, false, "R14-agent-1: a late roots answer applies");
        const noRootsClient = [];
        const plain = createMcpDispatcher({ send: (m) => noRootsClient.push(m) });
        await plain({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
        await plain({ jsonrpc: "2.0", method: "notifications/initialized" });
        assert.deepEqual(noRootsClient, [], "R14-agent-1: a client without the roots capability is not asked");

        // R14-agent-9: a response object from the client is consumed, never answered with an error.
        assert.equal(await dispatch({ jsonrpc: "2.0", id: 9001, result: {} }), null, "R14-agent-9: a client response gets no reply");
        assert.equal(await dispatch({ jsonrpc: "2.0", id: "x", error: { code: -32601, message: "no roots" } }), null);
        assert.equal((await dispatch({ jsonrpc: "2.0", id: 9002 })).error.code, -32600, "R14-agent-9 control: a message that is neither request nor response is still invalid");

        // R14-agent-9: an argument the tool does not know is reported, not silently dropped.
        const withUnknown = await call(rooted, "dsaf_recon", { target: proj, scop: "src", format: "json" });
        assert.equal(withUnknown.isError, false);
        assert.equal(JSON.parse(withUnknown.content[0].text).schema, "dsaf-recon/1", "R14-agent-9: the result is still the first content item");
        assert.match(withUnknown.content[1].text, /^Note: dsaf_recon ignored unknown argument\(s\): scop\. It takes: target, /);
        assert.equal((await call(rooted, "dsaf_tokens", { target: proj, format: "json", maxFindings: 5 })).content.length, 1, "R14-agent-9 control: known arguments add no note");
      } finally {
        if (savedRootsEnv !== undefined) process.env.DSAF_MCP_ROOTS = savedRootsEnv;
        rmSync(rootsBase, { recursive: true, force: true });
      }
    }
  });

  await section("r14-agent-9", async () => {
    // R14-agent-9: NDJSON lines after a rejected Content-Length header are served again. The line right after the header is
    // its body and stays dropped, and so does everything after a body that is not one whole message.
    {
      const pingLine = (id) => `${JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })}\n`;
      for (const [chunks, ids] of [
        [[`Content-Length: abc\r\n\r\n${pingLine(1)}${pingLine(2)}${pingLine(3)}`], [2, 3]],
        [[pingLine(0), "Content-Length: abc\r\n\r\n", pingLine(1), pingLine(2)], [0, 2]],
        [[`Content-Length: abc\r\n\r\n{\n${pingLine(1)}}\n${pingLine(2)}`], []],
        [[`Content-Length: abc\r\n\r\n${pingLine(1)}`, formatMcpResponse({ jsonrpc: "2.0", id: 4, method: "ping" }, "content-length")], [4]],
      ]) {
        const got = [], errs = [];
        const rd = createFrameReader((m) => got.push(m.id), (e) => errs.push(e.message));
        for (const c of chunks) rd(c);
        assert.deepEqual(got, ids, `R14-agent-9: ${JSON.stringify(chunks)}`);
        assert.deepEqual(errs, ["Invalid Content-Length: abc"]);
      }
      // R14-agent-17: stdout carries JSON-RPC only. What the server process or the tool worker prints goes to stderr, and no
      // child process a tool starts may inherit stdout. The preload runs in the server and the tool worker; it prints at defined
      // moments, not from a timer that may fire before the server is loaded, and notes in a file that it did. Whether the
      // text arrives on stderr is not checked: a thread's output, or output at exit, may be lost there.
      const strayDir = mkdtempSync(join(tmpdir(), "dsaf-mcp-stray-"));
      const strayProj = join(strayDir, "proj");
      try {
        const git = (...a) => assert.equal(spawnSync("git", ["-C", strayProj, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a]).status, 0);
        mkdirSync(strayProj);
        writeFileSync(join(strayProj, "a.html"), "<h1>x</h1>\n");
        git("init", "-q");
        git("add", ".");
        git("commit", "-qm", "x");
        const preload = join(strayDir, "stray.mjs");
        writeFileSync(
          preload,
          `import cp from "node:child_process";
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { isMainThread, workerData } from "node:worker_threads";
const note = (text) => appendFileSync(process.env.STRAY_LOG, text + "\\n");
const print = (at) => {
  console.log("stray-console-" + at);
  process.stdout.write("stray-write-" + at + "\\n");
  note("printed " + at);
};
if (isMainThread) process.on("exit", () => print("server-exit"));
if (workerData?.dsafMcpToolWorker) {
  print("load");
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
    const real = cp[name];
    cp[name] = (...args) => {
      const stdio = args.findLast((a) => a && typeof a === "object" && !Array.isArray(a))?.stdio ?? "pipe";
      const script = [args[0], ...(Array.isArray(args[1]) ? args[1] : [])].find((a) => /\\.mjs$/.test(a) && !a.includes("parent-watch")) ?? args[0];
      note("child " + basename(script) + " stdout=" + String(Array.isArray(stdio) ? stdio[1] : stdio));
      print("call");
      return real(...args);
    };
  }
  syncBuiltinESMExports();
}
`
        );
        const calls = [["dsaf_hook_check", { target: ".", changedLines: "HEAD" }], ["dsaf_classify_diff", { target: "." }], ["dsaf_doctor", { target: "." }], ["dsaf_inspect", { target: "a.html" }]];
        const strayLog = join(strayDir, "stray.log");
        const strayRun = spawnSync(process.execPath, [mcpServerFile], {
          cwd: strayProj,
          input: calls.map(([name, args], id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })).join("\n") + `\n${pingLine(9)}`,
          encoding: "utf8",
          // The version lookup of dsaf_doctor runs, against a port nobody listens on.
          env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --import ${pathToFileURL(preload).href}`, STRAY_LOG: strayLog, HOME: join(strayDir, "home"), USERPROFILE: join(strayDir, "home"), CI: "", DSAF_OFFLINE: "", DSAF_NO_UPDATE_CHECK: "", npm_config_registry: "http://127.0.0.1:9" },
        });
        assert.deepEqual(strayRun.stdout.trim().split("\n").map((l) => JSON.parse(l).id).sort(), [0, 1, 2, 3, 9], "R14-agent-17: stdout carries JSON-RPC only");
        const strayText = readFileSync(strayLog, "utf8");
        for (const at of ["load", "call", "server-exit"]) assert.ok(strayText.includes(`printed ${at}\n`), `R14-agent-17: ${at} is covered: ${strayText}`);
        const children = [...strayText.matchAll(/^child (\S+) stdout=(\S+)$/gm)];
        assert.deepEqual([...new Set(children.map((m) => m[2]))], ["pipe"], "R14-agent-17: no child of a tool inherits stdout");
        for (const name of [/^git/, /^update-check\.mjs$/, /^audit-runtime\.mjs$/]) assert.ok(children.some((m) => name.test(m[1])), `R14-agent-17: ${name} is covered: ${children.map((m) => m[1])}`);
      } finally {
        rmSync(strayDir, { recursive: true, force: true });
      }
    }
  });

  await section("r14-agent-28", async () => {
    // R14-agent-28: a server that is ended takes the child process of a running tool with it: the browser run of dsaf_inspect
    // and the version lookup of dsaf_doctor. The preload keeps each child from ending by itself. HOLD_START: it also stops the
    // child, before anything of DSAF runs in it, until the server is gone.
    const dir = mkdtempSync(join(tmpdir(), "dsaf-mcp-orphan-"));
    try {
      writeFileSync(join(dir, "a.html"), "<h1>x</h1>\n");
      const preload = join(dir, "hold.mjs");
      writeFileSync(
        preload,
        `import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { isMainThread } from "node:worker_threads";
if (isMainThread && /^(?:audit-runtime|update-check)\\.mjs$/.test(basename(process.argv[1] ?? ""))) {
  const { exit } = process;
  process.exit = (code) => (code === 143 ? exit.call(process, code) : undefined);
  setInterval(() => {}, 1000);
  const parent = process.ppid;
  writeFileSync(process.env.HOLD_LOG, String(process.pid));
  const hasParent = () => {
    try {
      return process.ppid === parent && process.kill(parent, 0);
    } catch {
      return false;
    }
  };
  while (process.env.HOLD_START && hasParent()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
`
      );
      const alive = (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const until = async (check, what) => {
        for (const end = Date.now() + budgetMs(30_000); !check(); await new Promise((r) => setTimeout(r, 50))) assert.ok(Date.now() < end, what);
      };
      for (const [name, args, signal, start = ""] of [["dsaf_inspect", { target: "a.html" }, "SIGTERM"], ["dsaf_inspect", { target: "a.html" }, "SIGKILL"], ["dsaf_doctor", { target: "." }, "SIGTERM"], ["dsaf_inspect", { target: "a.html" }, "SIGTERM", "1"]]) {
        const log = join(dir, `${name}-${signal}${start}`);
        const server = spawn(process.execPath, [mcpServerFile], {
          cwd: dir,
          stdio: ["pipe", "ignore", "ignore"],
          env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --import ${pathToFileURL(preload).href}`, HOLD_LOG: log, HOLD_START: start, DSAF_MCP_ROOTS: dir, HOME: join(dir, "home"), USERPROFILE: join(dir, "home"), CI: "", DSAF_OFFLINE: "", DSAF_NO_UPDATE_CHECK: "", npm_config_registry: "http://127.0.0.1:9" },
        });
        server.stdin.on("error", () => {});
        server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`);
        try {
          await until(() => existsSync(log) && readFileSync(log, "utf8") !== "", `R14-agent-28: ${name} starts its child`);
        } finally {
          server.kill(signal);
        }
        const pid = Number(readFileSync(log, "utf8"));
        await until(() => !alive(pid), `R14-agent-28: ${name} ${signal}${start && " while the child starts"}: process ${pid} outlives the server`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await section("r14-agent-5", async () => {
    // R14-agent-5: an existing entry keeps what the user added; only command and args are DSAF's.
    {
      const mergeHome = mkdtempSync(join(tmpdir(), "dsaf-mcp-merge-"));
      try {
        const cfgFile = join(mergeHome, ".claude.json");
        const install = () => installMcpConfig({ agent: "claude", scope: "user", home: mergeHome, dsafBin: mcpServerFile, tmpRoots: [] })[0];
        const dsaf = { type: "stdio", command: "old", args: ["x"], env: { DSAF_MCP_ROOTS: "/work" }, disabled: true };
        writeFileSync(cfgFile, JSON.stringify({ numStartups: 7, mcpServers: { other: { command: "o" }, dsaf } }));
        assert.equal("unchanged" in install(), false);
        const merged = JSON.parse(readFileSync(cfgFile, "utf8"));
        assert.deepEqual(merged, { numStartups: 7, mcpServers: { other: { command: "o" }, dsaf: { ...dsaf, command: "node", args: [mcpServerFile, "mcp"] } } });
        // An entry that is already right: the file is not rewritten.
        writeFileSync(cfgFile, JSON.stringify(merged));
        assert.equal(install().unchanged, true);
        assert.equal(readFileSync(cfgFile, "utf8"), JSON.stringify(merged), "R14-agent-5: an up-to-date config keeps its bytes");

        // R14-agent-9: a client that writes the file between DSAF's read and its rename does not lose that write. The
        // client is played by the first JSON.stringify call that serialises DSAF's merged config.
        const stringify = JSON.stringify;
        const withClientWrites = (times, fn) => {
          let n = 0;
          JSON.stringify = (v, ...rest) => {
            const out = stringify(v, ...rest);
            if (rest[1] === "  " && v?.mcpServers && n < times) writeFileSync(cfgFile, stringify({ numStartups: 100 + ++n, mcpServers: { added: { command: "a" } } }));
            return out;
          };
          try {
            return fn();
          } finally {
            JSON.stringify = stringify;
          }
        };
        writeFileSync(cfgFile, "{}");
        withClientWrites(2, install);
        const raced = JSON.parse(readFileSync(cfgFile, "utf8"));
        assert.equal(raced.numStartups, 102, "R14-agent-9: the client's last write survives");
        assert.deepEqual(Object.keys(raced.mcpServers), ["added", "dsaf"]);
        writeFileSync(cfgFile, "{}");
        assert.throws(() => withClientWrites(99, install), /keeps changing while DSAF updates it/);
        assert.equal(readFileSync(cfgFile, "utf8").includes("dsaf"), false, "R14-agent-9: a file that never settles is left to the client");
        assert.deepEqual(readdirSync(mergeHome), [".claude.json"], "no temporary file is left behind");
      } finally {
        rmSync(mergeHome, { recursive: true, force: true });
      }
    }
  });

  await section("r14-agent-4", async () => {
    // R14-agent-4: results are sized for a model's context.
    {
      const sizeDir = mkdtempSync(join(tmpdir(), "dsaf-mcp-size-"));
      try {
        writeFileSync(join(sizeDir, "many.css"), Array.from({ length: 60 }, (_, i) => `.c${i}:focus { outline: none; }`).join("\n") + "\n");
        const sizeCall = async (name, args) => (await dispatch({ jsonrpc: "2.0", id: 9100, method: "tools/call", params: { name, arguments: { target: sizeDir, ...args } } })).result;
        const dflt = await sizeCall("dsaf_hook_check", {});
        const dfltText = dflt.content[0].text;
        const dfltJson = JSON.parse(dfltText);
        assert.equal(dfltText, JSON.stringify(dfltJson), "R14-agent-4: JSON results are compact");
        assert.equal("active" in dfltJson, false, "R14-agent-4: dsaf_hook_check returns one list of findings, not two copies");
        assert.equal(dfltJson.findings.length, 50, "R14-agent-4: 50 findings by default");
        assert.deepEqual(dfltJson.truncated, { total: 60, included: 50, lists: { findings: { total: 60, included: 50 } } });
        assert.equal(dfltJson.counts.floor, 60, "R14-agent-4: counts cover every finding");
        assert.equal(dfltJson.passed, false);
        assert.equal(JSON.parse((await sizeCall("dsaf_hook_check", { maxFindings: 3 })).content[0].text).findings.length, 3);
        const all = JSON.parse((await sizeCall("dsaf_hook_check", { maxFindings: 0 })).content[0].text);
        assert.equal(all.findings.length, 60, "R14-agent-4: maxFindings 0 lifts the limit");
        assert.equal("truncated" in all, false);
        for (const bad of [-1, 1.5, "10"]) {
          const res = await sizeCall("dsaf_hook_check", { maxFindings: bad });
          assert.equal(res.isError, true);
          assert.match(res.content[0].text, /'maxFindings' must be a non-negative integer/);
        }
        const dense = (await sizeCall("dsaf_hook_check", { format: "dense", maxFindings: 4 })).content[0].text;
        assert.equal(dense.split("\n").filter((l) => l.startsWith("floor|")).length, 4);
        assert.match(dense, /^DSAF v[^|]+\|dsaf-hook\/1\|FAIL\|floor=60\|/, "R14-agent-4: the dense header keeps the full counts");
        assert.match(dense, /\nTRUNCATED\|findings\|included=4\|total=60\n$/);
        // Floor first when a list of findings is cut; any other long list keeps its order; short lists are left alone.
        const mixed = shapeMcpResult({ ciFindings: ["finish", "reflex", "floor", "reflex", "floor"].map((tier, i) => ({ ruleId: `dsaf/r${i}`, tier })), names: ["b", "a", "c"], few: [{ ruleId: "dsaf/x", tier: "finish" }] }, 2);
        assert.deepEqual(mixed.ciFindings.map((f) => f.ruleId), ["dsaf/r2", "dsaf/r4"]);
        assert.deepEqual(mixed.names, ["b", "a"]);
        assert.equal(mixed.few.length, 1);
        assert.deepEqual(mixed.truncated, { total: 8, included: 4, lists: { ciFindings: { total: 5, included: 2 }, names: { total: 3, included: 2 } } });
        // The rules that apply to a path are a contract, not a list of findings: never cut.
        const rulesRes = JSON.parse((await sizeCall("dsaf_rules_for", { paths: ["many.css", "a.tsx"] })).content[0].text);
        assert.ok(rulesRes.applicableRules.length > 50 && !("truncated" in rulesRes), `R14-agent-4: dsaf_rules_for lists every rule (${rulesRes.applicableRules.length})`);
        // R14-agent-14: DSAF's own rule help is whole, however long; a finding that quotes it too.
        const { RULE_CATALOG } = await import("./ci-report.mjs");
        for (const rule of rulesRes.applicableRules) assert.equal(rule.help, RULE_CATALOG[rule.id].help, `R14-agent-14: ${rule.id}`);
        assert.ok(rulesRes.applicableRules.some((rule) => rule.help.length > 500), "R14-agent-14: the case is covered");
        // R14-agent-14: a list inside a list is reported under the name of the outer list.
        assert.deepEqual(shapeMcpResult({ clusters: [["a", "b", "c"], ["d", "e", "f"], ["g"]], b: [{ in: [1, 2, 3] }] }, 2).truncated, {
          total: 12,
          included: 8,
          lists: { clusters: { total: 9, included: 6 }, in: { total: 3, included: 2 } },
        });
        // Text taken from an audited file cannot flood the reply.
        const long = "x".repeat(10_500);
        writeFileSync(join(sizeDir, "DESIGN.md"), `---\nname: "${long}"\ncolors:\n  canvas: "#ffffff"\n  ink: "#0f172a"\n---\n# Spec\n`);
        const dm = await sizeCall("dsaf_design_md", {});
        assert.ok(dm.content[0].text.includes(`${"x".repeat(500)}… [10000 more characters]`), "R14-agent-4: a long string from a file is cut and says by how much");
        assert.equal(dm.content[0].text.includes("x".repeat(501)), false);
        assert.equal(shapeMcpResult({ doc: long }, 50, { capStrings: false }).doc, long, "R14-agent-4: an export document is returned whole");
      } finally {
        rmSync(sizeDir, { recursive: true, force: true });
      }
    }
  });

  await section("r14-agent-19", () => {
    // R14-agent-19: a client config keeps its layout, and a number that JavaScript cannot hold is not changed.
    const home = mkdtempSync(join(tmpdir(), "dsaf-mcp-layout-"));
    try {
      const file = join(home, ".claude.json");
      const install = (agent) => installMcpConfig({ agent, scope: "user", home, packageTag: "2026.1.1", tmpRoots: [] });
      writeFileSync(file, '\uFEFF{\n\t"n": 1,\n\t"list": [\n\t\t1\n\t]\n}');
      install("claude");
      const text = readFileSync(file, "utf8");
      assert.ok(text.startsWith('\uFEFF{\n\t"n": 1,\n\t"list": [\n\t\t1\n\t],\n\t"mcpServers": {\n\t\t"dsaf"') && text.endsWith("\n\t}\n}"), `R14-agent-19: ${JSON.stringify(text)}`);
      const big = '{\n\t"n": 12345678901234567890\n}\n';
      writeFileSync(file, big);
      assert.throws(() => install("claude"), /12345678901234567890/);
      assert.equal(readFileSync(file, "utf8"), big, "the file stays");
      mkdirSync(join(home, ".codex"));
      writeFileSync(join(home, ".codex/config.toml"), "\uFEFFn = 12345678901234567890\n");
      install("codex");
      assert.ok(readFileSync(join(home, ".codex/config.toml"), "utf8").startsWith("\uFEFFn = 12345678901234567890\n"), "R14-agent-19: a byte order mark stays in TOML too");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  await section("r14-agent-6", async () => {
    // R14-agent-6: tool calls run in a worker that the server can stop.
    {
      const workDir = mkdtempSync(join(tmpdir(), "dsaf-mcp-worker-"));
      const runner = createToolWorkerRunner();
      const hasty = createToolWorkerRunner({ timeoutMs: 1 });
      try {
        writeFileSync(join(workDir, "a.css"), ".a:focus { outline: none; }\n");
        const first = runner.run("dsaf_hook_check", { target: workDir }, null);
        const queued = runner.run("dsaf_recon", { target: workDir }, null);
        assert.equal(runner.load(), 2);
        queued.cancel();
        assert.equal(await queued.promise, null, "R14-agent-6: a cancelled call that was waiting gets no reply");
        const firstOut = await first.promise;
        assert.equal(firstOut.isError, false, firstOut.text);
        assert.equal(JSON.parse(firstOut.text).counts.floor, 1, "R14-agent-6: the worker returns the same result as an in-thread call");
        const running = runner.run("dsaf_audit", { target: workDir }, null);
        running.cancel();
        assert.equal(await running.promise, null, "R14-agent-6: a cancelled running call is stopped and gets no reply");
        const afterCancel = await runner.run("dsaf_recon", { target: workDir }, null).promise;
        assert.equal(afterCancel.isError, false, `R14-agent-6: the next call runs in a fresh worker: ${afterCancel.text}`);
        const refused = await runner.run("dsaf_recon", { target: workDir }, resolveMcpRoots({ env: {}, cwd: join(workDir, "nowhere"), home: "" })).promise;
        assert.match(refused.text, /outside the workspace root/, "R14-agent-6: the workspace root is enforced inside the worker");
        const late = await hasty.run("dsaf_audit", { target: workDir }, null).promise;
        assert.equal(late.isError, true);
        assert.match(late.text, /^dsaf_audit was stopped after 1 ms\..*DSAF_MCP_CALL_TIMEOUT_MS/, "R14-agent-6: a call past its deadline is stopped and says so");
        assert.equal(hasty.load(), 0);
        // notifications/cancelled reaches the running call through the dispatcher.
        const cancelling = createMcpDispatcher({ roots: null, runTool: runner.run });
        const doomed = cancelling({ jsonrpc: "2.0", id: "call-7", method: "tools/call", params: { name: "dsaf_audit", arguments: { target: workDir } } });
        assert.deepEqual(await cancelling({ jsonrpc: "2.0", id: 8, method: "ping" }), { jsonrpc: "2.0", id: 8, result: {} }, "R14-agent-6: ping is answered while a call runs");
        assert.equal(await cancelling({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "call-7", reason: "user" } }), null);
        assert.equal(await doomed, null, "R14-agent-6: notifications/cancelled stops the call and no reply is sent");
        assert.equal(await cancelling({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "unknown" } }), null, "R14-agent-6: cancelling an unknown call is a no-op");

        // R14-agent-13: setTimeout fires at once above 2^31 - 1, so the limit is capped; 0 means none; the rest is refused at start.
        const limit = (v) => mcpCallTimeoutMs({ DSAF_MCP_CALL_TIMEOUT_MS: v });
        assert.deepEqual([limit(undefined), limit(" "), limit("900"), limit("0"), limit("2147483648"), limit("9".repeat(40))], [120_000, 120_000, 900, 0, 2 ** 31 - 1, 2 ** 31 - 1]);
        for (const bad of ["-1", "1.5", "2m", "Infinity"]) assert.throws(() => limit(bad), /^Error: Invalid DSAF_MCP_CALL_TIMEOUT_MS/);
        const endless = createToolWorkerRunner({ timeoutMs: 0 });
        assert.equal((await endless.run("dsaf_recon", { target: workDir }, null).promise).isError, false, "R14-agent-13: 0 = no limit");
        endless.close();
        const serve = (env, input) => spawnSync(process.execPath, [mcpServerFile], { cwd: workDir, input, encoding: "utf8", env: { ...process.env, ...env } });
        const refusedStart = serve({ DSAF_MCP_CALL_TIMEOUT_MS: "soon" }, "");
        assert.equal(refusedStart.status, 2);
        assert.match(refusedStart.stderr, /^ERROR: Invalid DSAF_MCP_CALL_TIMEOUT_MS "soon"/);

        // R14-agent-14: an invalid policy variable is named in the tool error; the worker used to exit without the reason.
        const callLine = (id, name) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { target: "." } } }) + "\n";
        for (const [name, value] of [["DSAF_PROFILE", "STRICT"], ["DSAF_MAX_FILE_BYTES", "big"], ["DSAF_FILE_TIMEOUT_MS", "-1"]]) {
          const replies = serve({ [name]: value }, callLine(1, "dsaf_hook_check") + callLine(2, "dsaf_recon")).stdout.trim().split("\n").map((l) => JSON.parse(l));
          assert.equal(replies.length, 2);
          for (const { result } of replies) {
            assert.equal(result.isError, true);
            assert.ok(result.content[0].text.startsWith(`Invalid ${name} '${value}'.`), result.content[0].text);
          }
        }

        // R14-agent-14: calls that wait for the client's roots do not stop the server from reading the answer.
        const elsewhere = join(workDir, "elsewhere"); // the fallback root does not hold the target
        mkdirSync(elsewhere);
        const flood = spawn(process.execPath, [mcpServerFile], { cwd: elsewhere, stdio: ["pipe", "pipe", "ignore"] });
        const say = (m) => flood.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
        let seen = "";
        const answers = [];
        flood.stdout.setEncoding("utf8").on("data", (chunk) => {
          const lines = (seen + chunk).split("\n");
          seen = lines.pop();
          for (const m of lines.map((l) => JSON.parse(l))) {
            if (m.method === "roots/list") setTimeout(() => say({ id: m.id, result: { roots: [{ uri: pathToFileURL(workDir).href }] } }), 100);
            else if (m.id >= 100) answers.push(m.result);
            if (answers.length === 20) flood.stdin.end();
          }
        });
        say({ id: 1, method: "initialize", params: { capabilities: { roots: {} } } });
        say({ method: "notifications/initialized" });
        for (let i = 0; i < 20; i++) say({ id: 100 + i, method: "tools/call", params: { name: "dsaf_recon", arguments: { target: workDir } } });
        await new Promise((r) => flood.on("close", r));
        assert.deepEqual([answers.length, answers.filter((a) => a.isError).length], [20, 0], "R14-agent-14: 20 calls before the roots answer all run");

        // R14-agent-14: an MCP inspect never loads playwright from the target, so the advice must not send the user there.
        writeFileSync(join(workDir, "a.html"), "<h1>x</h1>");
        const inspected = await runner.run("dsaf_inspect", { target: join(workDir, "a.html") }, null).promise;
        if (inspected.text.includes("Playwright not found")) {
          assert.match(inspected.text, /where dsaf itself is installed/);
          assert.doesNotMatch(inspected.text, /in your target project/);
        }
      } finally {
        runner.close();
        hasty.close();
        rmSync(workDir, { recursive: true, force: true });
      }
    }
  });

  if (finish() !== 0) return 1;
  console.log("DSAF_MCP_SELF_TEST_PASSED (16 tools + lazy-load + dense + queued Content-Length & NDJSON framing + mcp install)");
  return 0;
}
