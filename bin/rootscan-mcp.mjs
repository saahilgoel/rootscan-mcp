#!/usr/bin/env node
// rootscan-mcp: thin stdio <-> Streamable HTTP proxy for the hosted Rootscan
// site-check MCP server. Zero dependencies, Node >= 18 (global fetch).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8"));
const VERSION = pkg.version;
const UPSTREAM = process.env.ROOTSCAN_MCP_URL || "https://mcp.rootscan.ai/mcp";
const TIMEOUT = Number(process.env.ROOTSCAN_MCP_TIMEOUT_MS) || 120000;

const argv = process.argv.slice(2);
if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write(VERSION + "\n");
  process.exit(0);
}
if (argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(
    `rootscan-mcp ${VERSION}\n` +
      `stdio proxy to the hosted Rootscan site-check MCP server.\n\n` +
      `Usage: rootscan-mcp            start the stdio proxy\n` +
      `       rootscan-mcp --version  print version\n\n` +
      `Env: ROOTSCAN_MCP_URL (default ${UPSTREAM})\n` +
      `     ROOTSCAN_MCP_TIMEOUT_MS (default ${TIMEOUT})\n`
  );
  process.exit(0);
}

let negotiatedProtocolVersion = null;
let sessionId = null;
const inflight = new Set(); // AbortControllers
const pending = new Set(); // in-flight handler promises

function log(msg) {
  try { process.stderr.write("rootscan-mcp: " + msg + "\n"); } catch {}
}

function writeLine(s) {
  try { process.stdout.write(s + "\n"); }
  catch (e) { if (e && e.code === "EPIPE") process.exit(0); }
}

function emit(msg) {
  if (Array.isArray(msg)) { for (const m of msg) emit(m); return; }
  if (msg && typeof msg === "object" && msg.result &&
      typeof msg.result === "object" && typeof msg.result.protocolVersion === "string") {
    negotiatedProtocolVersion = msg.result.protocolVersion;
  }
  writeLine(JSON.stringify(msg));
}

function writeError(id, message) {
  emit({ jsonrpc: "2.0", id, error: { code: -32000, message } });
}

function buildHeaders() {
  const h = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
    "User-Agent": `rootscan-mcp/${VERSION}`,
  };
  if (negotiatedProtocolVersion) h["MCP-Protocol-Version"] = negotiatedProtocolVersion;
  if (sessionId) h["Mcp-Session-Id"] = sessionId;
  return h;
}

function excerpt(text) {
  return (text || "").replace(/\s+/g, " ").trim().slice(0, 200);
}

async function handleSSE(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const flush = () => {
    let sep;
    while ((sep = buf.indexOf("\n\n")) >= 0) {
      processSSEEvent(buf.slice(0, sep));
      buf = buf.slice(sep + 2);
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
    flush();
  }
  buf = (buf + decoder.decode()).replace(/\r\n/g, "\n");
  flush();
  if (buf.trim()) processSSEEvent(buf);
}

function processSSEEvent(block) {
  let eventType = "message";
  const dataLines = [];
  for (const line of block.split("\n")) {
    if (line === "" || line.startsWith(":")) continue; // blank or comment/keepalive
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let val = colon === -1 ? "" : line.slice(colon + 1);
    if (val.startsWith(" ")) val = val.slice(1);
    if (field === "event") eventType = val;
    else if (field === "data") dataLines.push(val);
  }
  if (eventType !== "message" || !dataLines.length) return;
  const data = dataLines.join("\n");
  if (!data.trim()) return;
  try { emit(JSON.parse(data)); }
  catch { log("could not parse SSE data as JSON"); }
}

async function handleClientMessage(msg, raw) {
  const hasId = msg && typeof msg === "object" && msg.id !== undefined && msg.id !== null;
  const isRequest = hasId && typeof msg.method === "string";
  const id = hasId ? msg.id : null;

  const controller = new AbortController();
  inflight.add(controller);
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const res = await fetch(UPSTREAM, {
      method: "POST",
      headers: buildHeaders(),
      body: raw,
      signal: controller.signal,
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) sessionId = sid;
    const ctype = (res.headers.get("content-type") || "").toLowerCase();

    if (res.status === 202 || res.status === 204) {
      await res.arrayBuffer().catch(() => {});
      return;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (ctype.includes("application/json") && text) {
        try {
          const parsed = JSON.parse(text);
          const looksRpc = parsed && typeof parsed === "object" &&
            ("jsonrpc" in parsed || "error" in parsed || "result" in parsed ||
             (Array.isArray(parsed) && parsed.length));
          if (looksRpc) { emit(parsed); return; } // forward upstream JSON-RPC error body
        } catch {}
      }
      const detail = `upstream HTTP ${res.status}` + (text ? `: ${excerpt(text)}` : "");
      log(detail);
      if (isRequest) writeError(id, detail);
      return;
    }
    if (ctype.includes("text/event-stream")) { await handleSSE(res); return; }
    const text = await res.text();
    if (!text.trim()) return; // empty body: nothing to forward
    try { emit(JSON.parse(text)); }
    catch { log("could not parse JSON response from upstream"); }
  } catch (err) {
    const message = err && err.name === "AbortError"
      ? "upstream request aborted or timed out"
      : `upstream request failed: ${err && err.message ? err.message : String(err)}`;
    log(message);
    if (isRequest) writeError(id, message);
  } finally {
    clearTimeout(timer);
    inflight.delete(controller);
  }
}

function dispatchLine(line) {
  if (line.endsWith("\r")) line = line.slice(0, -1);
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); }
  catch { log("ignoring non-JSON line from client"); return; }
  const p = handleClientMessage(msg, line).catch((e) => log(String(e)));
  pending.add(p);
  p.finally(() => pending.delete(p));
}

let stdinBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuffer += chunk;
  let idx;
  while ((idx = stdinBuffer.indexOf("\n")) >= 0) {
    let line = stdinBuffer.slice(0, idx);
    stdinBuffer = stdinBuffer.slice(idx + 1);
    dispatchLine(line);
  }
});
process.stdin.on("end", async () => {
  // A final message without a trailing newline is still a complete message.
  if (stdinBuffer.trim()) { const rest = stdinBuffer; stdinBuffer = ""; dispatchLine(rest); }
  while (pending.size) await Promise.allSettled([...pending]);
  process.exit(0);
});

function shutdownNow() {
  for (const c of inflight) { try { c.abort(); } catch {} }
  process.exit(0);
}
process.on("SIGINT", shutdownNow);
process.on("SIGTERM", shutdownNow);
process.stdout.on("error", (e) => { if (e && e.code === "EPIPE") process.exit(0); });
