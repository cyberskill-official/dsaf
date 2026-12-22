/**
 * The process that runs the MCP server's tool calls (started by createToolWorkerRunner in mcp-server.mjs). Its stdout is the
 * server's stderr, so nothing that tool code or a child of it prints can get into the JSON-RPC stream. It ends with the server.
 */
import { reportToolChildren, runToolCall } from "../mcp-server.mjs";

// The callback takes the error of a server that is gone; "disconnect" then ends this process.
const tell = (m) => process.connected && process.send(m, () => {});
const running = new Set();
reportToolChildren((m) => {
  if (m.exited) running.delete(m.childPid);
  else running.add(m.childPid);
  tell(m);
});
process.on("message", async ({ seq, name, args, rootInfo }) => tell({ seq, ...(await runToolCall(name, args, rootInfo)) }));
process.on("disconnect", () => {
  for (const pid of running) {
    try {
      process.kill(pid);
    } catch {}
  }
  process.exit(0);
});
