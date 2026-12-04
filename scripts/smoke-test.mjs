#!/usr/bin/env node
/**
 * Smoke test: speaks raw LSP over stdio to out/server/server.js and asserts
 *   1. broken fixture -> publishDiagnostics contains a pawncc error
 *   2. good fixture   -> completion finds `Add`, hover shows its syntax
 *
 * Usage: npm run smoke   (after `npm run compile`)
 * Compiler: $PAWNCC_BIN (+ $PAWNCC_LIBDIR as LD_LIBRARY_PATH), else the
 * vendored True Life RPG toolchain, else plain `pawncc` on PATH.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { existsSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const TRPG = resolve(root, "../True Life RPG");

const pawncc =
  process.env.PAWNCC_BIN ??
  (existsSync(join(TRPG, "tools/pawnc/pawncc")) ? join(TRPG, "tools/pawnc/pawncc") : "pawncc");
const env = { ...process.env };
const libdir = process.env.PAWNCC_LIBDIR ?? (existsSync(join(TRPG, "tools/pawnc/libpawnc.so")) ? join(TRPG, "tools/pawnc") : undefined);
if (libdir) env.LD_LIBRARY_PATH = libdir;

/* ---------- minimal LSP stdio client ---------- */

function createClient(serverScript) {
  const child = spawn(process.execPath, [serverScript, "--stdio"], { stdio: ["pipe", "pipe", "pipe"], env });
  let buffer = Buffer.alloc(0);
  const pending = new Map();
  const notifications = [];
 const notifWaiters = [];
  let nextId = 1;

  child.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const header = buffer.subarray(0, headerEnd).toString();
      const m = /content-length:\s*(\d+)/i.exec(header);
      if (!m) { buffer = buffer.subarray(headerEnd + 4); continue; }
      const len = Number(m[1]);
      const bodyStart = headerEnd + 4;
      if (buffer.length < bodyStart + len) return;
      const body = buffer.subarray(bodyStart, bodyStart + len).toString();
      buffer = buffer.subarray(bodyStart + len);
      handleMessage(JSON.parse(body));
    }
  });
  child.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

  function send(msg) {
    const json = JSON.stringify(msg);
    child.stdin.write(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);
  }

  function handleMessage(msg) {
    if (msg.id !== undefined && msg.method !== undefined) {
      // server -> client request: answer null so nothing hangs
      send({ jsonrpc: "2.0", id: msg.id, result: null });
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve: res, reject: rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(JSON.stringify(msg.error)));
      else res(msg.result);
      return;
    }
    if (msg.method === "textDocument/publishDiagnostics") {
      notifications.push(msg.params);
      for (let i = notifWaiters.length - 1; i >= 0; i--) {
        if (notifWaiters[i](msg.params)) notifWaiters.splice(i, 1);
      }
    }
  }

  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej });
        send({ jsonrpc: "2.0", id, method, params });
      });
    },
    notify(method, params) { send({ jsonrpc: "2.0", method, params }); },
    waitForDiagnostics(uri, timeoutMs = 15000) {
      const existing = notifications.find((p) => p.uri === uri);
      if (existing) return Promise.resolve(existing);
      return new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error(`timeout waiting for diagnostics: ${uri}`)), timeoutMs);
        notifWaiters.push((p) => {
          if (p.uri === uri) { clearTimeout(t); res(p); return true; }
          return false;
        });
      });
    },
    kill() { child.kill(); },
  };
}

function fileUri(p) { return `file://${p}`; }

async function withSession(fixtureName, fn) {
  const fixture = join(here, "fixtures", fixtureName);
  const client = createClient(join(root, "out", "server", "server.js"));
  try {
    await client.request("initialize", {
      processId: process.pid,
      rootUri: fileUri(fixture),
      capabilities: {},
      initializationOptions: {
        pawncc: { executable: pawncc, mainScript: "main.pwn", includePaths: ["."], flags: [], symbols: true, debounceMs: 0, env: libdir ? { LD_LIBRARY_PATH: libdir } : {} },
      },
    });
    client.notify("initialized", {});
    await fn(client, fixture);
  } finally {
    client.kill();
  }
}

let failures = 0;
function check(cond, label, extra = "") {
  if (cond) console.log(`  ok   ${label}`);
  else { failures++; console.log(`  FAIL ${label} ${extra}`); }
}

/* ---------- 1. broken fixture: diagnostics ---------- */
console.log("[1] diagnostics on broken fixture");
await withSession("broken", async (client, fixture) => {
  const main = join(fixture, "main.pwn");
  client.notify("textDocument/didOpen", {
    textDocument: { uri: fileUri(main), languageId: "pawn", version: 1, text: (await import("node:fs")).readFileSync(main, "utf8") },
  });
  const diags = await client.waitForDiagnostics(fileUri(main));
  check(diags.diagnostics.length >= 1, `got ${diags.diagnostics.length} diagnostic(s)`);
  const err = diags.diagnostics.find((d) => /undefined symbol/i.test(d.message));
  check(!!err, "undefined-symbol error reported", JSON.stringify(diags.diagnostics));
  check(diags.diagnostics.every((d) => d.source === "pawncc"), "all diagnostics tagged source=pawncc");
});

/* ---------- 2. good fixture: completion + hover ---------- */
console.log("[2] completion + hover on good fixture");
await withSession("good", async (client, fixture) => {
  const fs = await import("node:fs");
  const main = join(fixture, "main.pwn");
  const text = fs.readFileSync(main, "utf8");
  client.notify("textDocument/didOpen", {
    textDocument: { uri: fileUri(main), languageId: "pawn", version: 1, text },
  });
  // The server publishes diagnostics for open docs after each compile — that
  // is our signal that the symbol index is built.
  await client.waitForDiagnostics(fileUri(main));

  const line = text.split("\n").findIndex((l) => l.includes("= Add("));
  const character = text.split("\n")[line].indexOf("Add");
  const pos = { line, character };

  const items = await client.request("textDocument/completion", {
    textDocument: { uri: fileUri(main) },
    position: pos,
  });
  const list = Array.isArray(items) ? items : items?.items ?? [];
  const add = list.find((i) => i.label === "Add");
  check(!!add, `completion contains Add (${list.length} items)`);
  check(add?.detail === "Add(a, b)", `completion detail is the syntax (got: ${add?.detail})`);

  const hover = await client.request("textDocument/hover", {
    textDocument: { uri: fileUri(main) },
    position: pos,
  });
  const md = hover?.contents?.value ?? "";
  check(md.includes("Add(a, b)"), "hover shows signature", md);
  check(md.includes("a") && md.includes("b"), "hover lists params", md);
});

/* ---------- 3. real repo: index scale + diagnostics ---------- */
if (existsSync(join(TRPG, "gamemode/TrueLifeRPG.pwn"))) {
  console.log("[3] real gamemode repo (index scale)");
  const client = createClient(join(root, "out", "server", "server.js"));
  try {
    await client.request("initialize", {
      processId: process.pid,
      rootUri: fileUri(TRPG),
      capabilities: {},
      initializationOptions: {
        pawncc: {
          executable: pawncc,
          mainScript: "gamemode/TrueLifeRPG.pwn",
          includePaths: ["openmp-include", "includes"],
          flags: ["-;+"],
          symbols: true,
          debounceMs: 0,
          env: libdir ? { LD_LIBRARY_PATH: libdir } : {},
        },
      },
    });
    client.notify("initialized", {});
    const main = join(TRPG, "gamemode/TrueLifeRPG.pwn");
    const text = (await import("node:fs")).readFileSync(main, "utf8");
    client.notify("textDocument/didOpen", {
      textDocument: { uri: fileUri(main), languageId: "pawn", version: 1, text },
    });
    // Wait until the index exists (completion non-empty), up to 30s.
    let list = [];
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline && list.length < 1000) {
      const items = await client.request("textDocument/completion", {
        textDocument: { uri: fileUri(main) },
        position: { line: 0, character: 0 },
      });
      list = Array.isArray(items) ? items : items?.items ?? [];
      if (list.length < 1000) await new Promise((r) => setTimeout(r, 500));
    }
    check(list.length >= 1000, `indexed ${list.length} completion items (expect ~2000+)`);
    const cm = list.find((i) => i.label === "ChargeMoney");
    check(!!cm && /ChargeMoney\(playerid, amount, err\[\]\)/.test(cm.detail ?? ""), "ChargeMoney carries its real signature", cm?.detail);
    const diags = await client.waitForDiagnostics(fileUri(main), 30000);
    check(Array.isArray(diags.diagnostics), `repo diagnostics published (${diags.diagnostics.length} issue(s))`);
  } finally {
    client.kill();
  }
} else {
  console.log("[3] skipped (True Life RPG repo not found)");
}

console.log(failures === 0 ? "\nSMOKE OK" : `\nSMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
