import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const binPath = join(root, "bin", "rootscan-mcp.mjs");

// ---- helpers ---------------------------------------------------------------

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, port, url: `http://127.0.0.1:${port}/mcp` });
    });
  });
}

function startProxy(url) {
  const child = spawn(process.execPath, [binPath], {
    env: { ...process.env, ROOTSCAN_MCP_URL: url },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const state = { out: "", err: "", lines: [] };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    state.out += d;
    let i;
    while ((i = state.out.indexOf("\n")) >= 0) {
      state.lines.push(state.out.slice(0, i));
      state.out = state.out.slice(i + 1);
    }
  });
  child.stderr.on("data", (d) => { state.err += d; });
  return { child, state };
}

function send(child, obj) {
  child.stdin.write(JSON.stringify(obj) + "\n");
}

const settle = (ms) => new Promise((r) => setTimeout(r, ms));

function waitFor(cond, msg, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const iv = setInterval(() => {
      if (cond()) { clearInterval(iv); resolve(); }
      else if (Date.now() - start > timeout) {
        clearInterval(iv);
        reject(new Error("timeout waiting for " + msg));
      }
    }, 10);
  });
}

const waitLines = (state, n) =>
  waitFor(() => state.lines.length >= n, `${n} stdout line(s)`);

function readBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => resolve(body));
  });
}

function cleanup(t, child, server) {
  t.after(() => {
    try { child.kill("SIGKILL"); } catch {}
    if (server) try { server.close(); } catch {}
  });
}

// ---- 1. JSON upstream ------------------------------------------------------

test("JSON upstream: initialize + tools/call responses forwarded", { timeout: 10000 }, async (t) => {
  const received = [];
  const { server, url } = await startServer(async (req, res) => {
    const body = await readBody(req);
    const msg = JSON.parse(body);
    received.push({ headers: req.headers, msg });
    const result = msg.method === "initialize"
      ? { protocolVersion: "2025-06-18", serverInfo: { name: "mock" } }
      : { ok: true, method: msg.method };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
  const { child, state } = startProxy(url);
  cleanup(t, child, server);

  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "scan_website" } });

  await waitLines(state, 2);
  await settle(100);
  assert.equal(state.lines.length, 2, "exactly two response lines");

  const r1 = JSON.parse(state.lines[0]);
  const r2 = JSON.parse(state.lines[1]);
  assert.deepEqual([r1.id, r2.id].sort(), [1, 2]);

  const first = received[0].headers;
  assert.equal(first["content-type"], "application/json");
  assert.match(first["accept"], /application\/json/);
  assert.match(first["accept"], /text\/event-stream/);
});

// ---- 2. SSE upstream -------------------------------------------------------

test("SSE upstream: progress + response in order, nothing else", { timeout: 10000 }, async (t) => {
  // \r\n endings, a keepalive comment, and a multi-line data response.
  const sse =
    ": keepalive\r\n" +
    "\r\n" +
    "event: message\r\n" +
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}\r\n' +
    "\r\n" +
    "event: message\r\n" +
    'data: {"jsonrpc":"2.0",\r\n' +
    'data: "id":2,"result":{"ok":true}}\r\n' +
    "\r\n";
  const { server, url } = await startServer(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(sse);
  });
  const { child, state } = startProxy(url);
  cleanup(t, child, server);

  send(child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: {} });

  await waitLines(state, 2);
  await settle(100);
  assert.equal(state.lines.length, 2, "exactly two lines");

  const progress = JSON.parse(state.lines[0]);
  const response = JSON.parse(state.lines[1]);
  assert.equal(progress.method, "notifications/progress");
  assert.equal(response.id, 2);
  assert.equal(response.result.ok, true);
});

// ---- 3. client notification, 202 empty ------------------------------------

test("client notification: 202 empty body writes nothing to stdout", { timeout: 10000 }, async (t) => {
  const { server, url } = await startServer(async (req, res) => {
    await readBody(req);
    res.writeHead(202);
    res.end();
  });
  const { child, state } = startProxy(url);
  cleanup(t, child, server);

  send(child, { jsonrpc: "2.0", method: "notifications/initialized" });
  await settle(400);
  assert.equal(state.lines.length, 0, "nothing on stdout");
  assert.equal(state.out, "");
});

// ---- 4. upstream 500 and connection refused --------------------------------

test("upstream 500: JSON-RPC error with -32000 on stdout, stderr noted", { timeout: 10000 }, async (t) => {
  const { server, url } = await startServer(async (req, res) => {
    await readBody(req);
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("boom");
  });
  const { child, state } = startProxy(url);
  cleanup(t, child, server);

  send(child, { jsonrpc: "2.0", id: 10, method: "tools/call", params: {} });
  await waitLines(state, 1);
  await settle(50);

  for (const line of state.lines) JSON.parse(line); // all valid JSON
  const err = JSON.parse(state.lines[0]);
  assert.equal(err.id, 10);
  assert.equal(err.error.code, -32000);
  assert.match(err.error.message, /500/);
  assert.match(state.err, /rootscan-mcp:/);
});

test("connection refused: JSON-RPC error with -32000 on stdout", { timeout: 10000 }, async (t) => {
  const tmp = await startServer(() => {});
  const url = tmp.url;
  await new Promise((r) => tmp.server.close(r)); // close so the port refuses

  const { child, state } = startProxy(url);
  cleanup(t, child, null);

  send(child, { jsonrpc: "2.0", id: 11, method: "tools/call", params: {} });
  await waitLines(state, 1);

  const err = JSON.parse(state.lines[0]);
  assert.equal(err.id, 11);
  assert.equal(err.error.code, -32000);
  assert.match(state.err, /rootscan-mcp:/);
});

// ---- 5. invalid JSON line on stdin -----------------------------------------

test("invalid JSON line: proxy survives and serves next request", { timeout: 10000 }, async (t) => {
  const { server, url } = await startServer(async (req, res) => {
    const msg = JSON.parse(await readBody(req));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
  });
  const { child, state } = startProxy(url);
  cleanup(t, child, server);

  child.stdin.write("this is not json\n");
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

  await waitLines(state, 1);
  await settle(100);
  assert.equal(state.lines.length, 1);
  const r = JSON.parse(state.lines[0]); // valid JSON only
  assert.equal(r.id, 1);
  assert.match(state.err, /non-JSON/i);
});

// ---- 6. protocol version / session forwarding ------------------------------

test("protocol version and session id are forwarded on the next request", { timeout: 10000 }, async (t) => {
  const received = [];
  const { server, url } = await startServer(async (req, res) => {
    const msg = JSON.parse(await readBody(req));
    received.push(req.headers);
    if (msg.method === "initialize") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Mcp-Session-Id": "sess-abc",
      });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-06-18" },
      }));
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
    }
  });
  const { child, state } = startProxy(url);
  cleanup(t, child, server);

  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitLines(state, 1); // initialize response processed
  send(child, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  await waitLines(state, 2);

  const secondHeaders = received[1];
  assert.equal(secondHeaders["mcp-protocol-version"], "2025-06-18");
  assert.equal(secondHeaders["mcp-session-id"], "sess-abc");
});

// ---- 7. clean exit on stdin close ------------------------------------------

test("clean exit: closing stdin exits 0", { timeout: 10000 }, async (t) => {
  const { server, url } = await startServer(async (req, res) => {
    await readBody(req);
    res.writeHead(202);
    res.end();
  });
  const { child } = startProxy(url);
  cleanup(t, child, server);

  const exit = new Promise((resolve) => child.on("exit", resolve));
  child.stdin.end();
  const code = await exit;
  assert.equal(code, 0);
});

// ---- 8. --version ----------------------------------------------------------

test("--version prints version and exits 0", { timeout: 10000 }, async () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const res = spawnSync(process.execPath, [binPath, "--version"], { encoding: "utf8" });
  assert.equal(res.status, 0);
  assert.equal(res.stdout.trim(), pkg.version);
});

// ---- 9. banned strings + required copy -------------------------------------

test("banned strings absent; required copy present", { timeout: 10000 }, async () => {
  const banned = [
    "api coverage", "freemium", "every cve", "real-time", "realtime",
    "strix", "nvd", "github advisory", "wordfence",
    "in under a minute", "in seconds", "30 seconds",
    "per host", "per-host",
    "one-time", "apply a fix", "apply the fix", "apply the fixes",
  ];
  const files = ["README.md", "server.json", "package.json", "glama.json", "LICENSE"];
  for (const f of files) {
    const text = readFileSync(join(root, f), "utf8").toLowerCase();
    for (const b of banned) {
      assert.ok(!text.includes(b), `banned string "${b}" found in ${f}`);
    }
  }
  const readme = readFileSync(join(root, "README.md"), "utf8");
  // The npm package `rootscan-mcp` is not published; README must not tell
  // anyone to run or install it.
  for (const b of ["npx -y rootscan-mcp", '"-y", "rootscan-mcp"', "npx rootscan-mcp"]) {
    assert.ok(
      !readme.toLowerCase().includes(b.toLowerCase()),
      `unpublished-package instruction "${b}" found in README.md`
    );
  }
  assert.ok(
    readme.includes("Starts at $49. Typical custom apps around $149. Exact price shown before you pay."),
    "verbatim pricing line present"
  );
  assert.ok(
    readme.includes("MIT-licensed open-source proxy; scan engine is hosted at mcp.rootscan.ai"),
    "MIT sentence present"
  );
});

// ---- 10. metadata consistency + clean tarball ------------------------------

test("metadata consistency and clean npm tarball", { timeout: 30000 }, async (t) => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const srv = JSON.parse(readFileSync(join(root, "server.json"), "utf8"));

  assert.equal(pkg.mcpName, srv.name);
  assert.equal(pkg.version, srv.version);
  // server.json is remote-only since the registry publish (no npm package listed).
  if (Array.isArray(srv.packages) && srv.packages.length) {
    assert.equal(srv.packages[0].version, pkg.version);
  }
  assert.ok(srv.description.length <= 100, "server.json description <= 100 chars");

  const deps = Object.keys(pkg.dependencies || {});
  const devDeps = Object.keys(pkg.devDependencies || {});
  assert.equal(deps.length, 0, "no dependencies");
  assert.equal(devDeps.length, 0, "no devDependencies");

  const res = spawnSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: root, encoding: "utf8",
  });
  if (res.error && res.error.code === "ENOENT") {
    t.skip("npm not available");
    return;
  }
  assert.equal(res.status, 0, "npm pack exited 0");
  const parsed = JSON.parse(res.stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  const paths = entry.files.map((f) => f.path);
  const allowedTop = new Set(["package.json", "server.json", "README.md", "LICENSE"]);
  for (const p of paths) {
    const ok = p.startsWith("bin/") || allowedTop.has(p);
    assert.ok(ok, `unexpected file in tarball: ${p}`);
  }
  assert.ok(paths.includes("bin/rootscan-mcp.mjs"), "bin included");
  assert.ok(paths.includes("package.json"), "package.json included");
});

// ---- 11. final stdin line without trailing newline (regression) -------------

test("final stdin line without trailing newline is still forwarded", { timeout: 10000 }, async (t) => {
  const { server, url } = await startServer(async (req, res) => {
    const msg = JSON.parse(await readBody(req));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
  });
  const { child, state } = startProxy(url);
  cleanup(t, child, server);

  const exit = new Promise((resolve) => child.on("exit", resolve));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" })); // no "\n"
  child.stdin.end();
  const code = await exit;
  assert.equal(code, 0);
  assert.equal(state.lines.length, 1, "unterminated request forwarded");
  assert.equal(JSON.parse(state.lines[0]).id, 7);
});
