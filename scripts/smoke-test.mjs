#!/usr/bin/env node
/**
 * Smoke test: speaks raw LSP over stdio to out/server/server.js and asserts
 *   1. broken fixture -> publishDiagnostics contains a pawncc error
 *   2. good fixture   -> completion/hover on `Add`, plus tier 2b:
 *      definition (cross-file, local var, param), references, documentSymbol
 *   3. real repo      -> index scale, signature round-trip, tier 2b
 *      definition of a native + multi-file references with comments excluded
 *   4. bogus pawncc   -> error toast names the download source
 *   5. zero-config    -> temp workspace with a symlinked vendored compiler,
 *      default settings: detection + auto-LD_LIBRARY_PATH + mainScript walk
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
  const messages = [];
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
      // server -> client request: answer null so nothing hangs, but remember
      // actionable messages so tests can assert on them
      if (msg.method === "window/showMessageRequest") messages.push(msg.params);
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
    messages,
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

async function withSession(fixtureName, fn, executableOverride) {
  const fixture = join(here, "fixtures", fixtureName);
  const client = createClient(join(root, "out", "server", "server.js"));
  try {
    await client.request("initialize", {
      processId: process.pid,
      rootUri: fileUri(fixture),
      capabilities: {},
      initializationOptions: {
        pawncc: { executable: executableOverride ?? pawncc, mainScript: "main.pwn", includePaths: ["."], flags: [], symbols: true, env: libdir ? { LD_LIBRARY_PATH: libdir } : {} },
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

  const swap = await client.request("textDocument/codeAction", {
    textDocument: { uri: fileUri(main) },
    range: { start: { line: 4, character: 0 }, end: { line: 4, character: 0 } },
    context: { diagnostics: diags.diagnostics },
  });
  const swapList = Array.isArray(swap) ? swap : [];
  check(
    swapList.some((a) => a.title === 'Replace with "Add"'),
    `did-you-mean quick fix offered (${swapList.map((a) => a.title).join(" | ")})`,
    JSON.stringify(swapList)
  );

  const fwd = await client.request("textDocument/codeAction", {
    textDocument: { uri: fileUri(main) },
    range: { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } },
    context: { diagnostics: diags.diagnostics },
  });
  const fwdList = Array.isArray(fwd) ? fwd : [];
  check(
    fwdList.some((a) => a.title === 'Add forward declaration for "OnGameModeInit"'),
    `add-forward quick fix offered (${fwdList.map((a) => a.title).join(" | ")})`,
    JSON.stringify(fwdList)
  );
});

/* ---------- 2. good fixture: completion + hover ---------- */
console.log("[2] completion + hover on good fixture");
await withSession("good", async (client, fixture) => {
  const fs = await import("node:fs");
  const main = join(fixture, "main.pwn");
  const helper = join(fixture, "helper.inc");
  const text = fs.readFileSync(main, "utf8");
  const helperText = fs.readFileSync(helper, "utf8");
  const addLine = helperText.split("\n").findIndex((l) => l.includes("stock Add"));
  client.notify("textDocument/didOpen", {
    textDocument: { uri: fileUri(main), languageId: "pawn", version: 1, text },
  });
  // The server publishes diagnostics for open docs after each compile — that
  // is our signal that the symbol index is built.
  const gdiags = await client.waitForDiagnostics(fileUri(main));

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
  const addDoc = typeof add?.documentation === "string" ? add.documentation : (add?.documentation?.value ?? "");
  check(addDoc.includes("Adds two numbers"), `completion carries the pawndoc comment (${addDoc.slice(0, 60)})`, "");

  const hover = await client.request("textDocument/hover", {
    textDocument: { uri: fileUri(main) },
    position: pos,
  });
  const md = hover?.contents?.value ?? "";
  check(
    md.includes("Add(a, b)") && md.includes("Adds two numbers") && md.includes("First addend") && md.includes("helper.inc"),
    "hover shows signature, pawndoc docs + defined-in location",
    md
  );
  check(md.includes("a") && md.includes("b"), "hover lists params", md);

  const sigLine = text.split("\n").findIndex((l) => l.includes("= Add("));
  const sigChar = text.split("\n")[sigLine].indexOf("3");
  const sig = await client.request("textDocument/signatureHelp", {
    textDocument: { uri: fileUri(main) },
    position: { line: sigLine, character: sigChar },
  });
  check(
    sig &&
      sig.signatures[0]?.label === "Add(a, b)" &&
      sig.signatures[0]?.parameters?.length === 2 &&
      sig.activeParameter === 1,
    `signature help on Add(2, |3) has label + activeParameter 1 (got ${JSON.stringify(sig)})`,
    ""
  );

  const defRes = await client.request("textDocument/definition", {
    textDocument: { uri: fileUri(main) },
    position: pos,
  });
  const defList = Array.isArray(defRes) ? defRes : defRes ? [defRes] : [];
  check(
    defList.some((d) => d.uri.endsWith("helper.inc") && d.range.start.line === addLine),
    "definition of Add resolves to helper.inc",
    JSON.stringify(defList)
  );

  const refRes = await client.request("textDocument/references", {
    textDocument: { uri: fileUri(main) },
    position: pos,
    context: { includeDeclaration: true },
  });
  const refList = Array.isArray(refRes) ? refRes : [];
  const addCallLine = text.split("\n").findIndex((l) => l.includes("= Add("));
  check(
    refList.some((r) => r.uri.endsWith("helper.inc") && r.range.start.line === addLine) &&
      refList.some((r) => r.uri === fileUri(main) && r.range.start.line === addCallLine) &&
      refList.length >= 2,
    `references cover definition + call site (${refList.length} total)`,
    JSON.stringify(refList)
  );

  const symRes = await client.request("textDocument/documentSymbol", {
    textDocument: { uri: fileUri(main) },
  });
  const symList = Array.isArray(symRes) ? symRes : [];
  check(
    symList.some((s) => s.name === "OnGameModeInit"),
    `documentSymbol outline has OnGameModeInit (${symList.map((s) => s.name).join(", ")})`,
    ""
  );
  const le = (a, b) => a.line < b.line || (a.line === b.line && a.character <= b.character);
  const flat = [];
  const flatten = (s) => {
    flat.push(s);
    (s.children ?? []).forEach(flatten);
  };
  symList.forEach(flatten);
  const contained = (s) => le(s.range.start, s.selectionRange.start) && le(s.selectionRange.end, s.range.end);
  check(
    flat.length > 0 && flat.every(contained),
    `all ${flat.length} documentSymbol selectionRanges inside ranges`,
    JSON.stringify(flat.filter((s) => !contained(s)))
  );

  const totalLine = text.split("\n").findIndex((l) => l.includes("new total"));
  const totalChar = text.split("\n")[totalLine].indexOf("total");
  const localDef = await client.request("textDocument/definition", {
    textDocument: { uri: fileUri(main) },
    position: { line: totalLine, character: totalChar },
  });
  const localList = Array.isArray(localDef) ? localDef : localDef ? [localDef] : [];
  check(
    localList.some((d) => d.uri === fileUri(main) && d.range.start.line === totalLine),
    "definition of local total -> its declaration",
    JSON.stringify(localList)
  );

  client.notify("textDocument/didOpen", {
    textDocument: { uri: fileUri(helper), languageId: "pawn", version: 1, text: fs.readFileSync(helper, "utf8") },
  });
  const helperLines = fs.readFileSync(helper, "utf8").split("\n");
  const retLine = helperLines.findIndex((l) => l.includes("return"));
  const paramChar = helperLines[retLine].indexOf("b");
  const paramDef = await client.request("textDocument/definition", {
    textDocument: { uri: fileUri(helper) },
    position: { line: retLine, character: paramChar },
  });
  const paramList = Array.isArray(paramDef) ? paramDef : paramDef ? [paramDef] : [];
  check(
    paramList.some((d) => d.uri.endsWith("helper.inc") && d.range.start.line === addLine),
    "definition of param b -> helper.inc",
    JSON.stringify(paramList)
  );

  const rmLine = text.split("\n").findIndex((l) => l.includes("unusedTint"));
  const rm = await client.request("textDocument/codeAction", {
    textDocument: { uri: fileUri(main) },
    range: { start: { line: rmLine, character: 0 }, end: { line: rmLine, character: 0 } },
    context: { diagnostics: gdiags.diagnostics },
  });
  const rmList = Array.isArray(rm) ? rm : [];
  check(
    rmList.some((a) => a.title === 'Remove unused variable "unusedTint"'),
    `unused-variable quick fix offered (${rmList.map((a) => a.title).join(" | ")})`,
    JSON.stringify(rmList)
  );

  const colors = await client.request("textDocument/documentColor", {
    textDocument: { uri: fileUri(main) },
  });
  const colorList = Array.isArray(colors) ? colors : [];
  check(
    colorList.length >= 1 && colorList[0].color.red > 0.99 && colorList[0].color.alpha === 1,
    `document color {FFFFFF} found (${colorList.length})`,
    JSON.stringify(colorList)
  );

  const linksRes = await client.request("textDocument/documentLink", {
    textDocument: { uri: fileUri(main) },
  });
  const linkList = Array.isArray(linksRes) ? linksRes : [];
  const incLine = text.split("\n").findIndex((l) => l.includes('#include "helper.inc"'));
  check(
    linkList.length === 1 &&
      linkList.some(
        (l) =>
          (l.target ?? "").endsWith("helper.inc") &&
          l.range.start.line === incLine &&
          l.range.start.character === text.split("\n")[incLine].indexOf('"helper.inc"') + 1
      ),
    `exactly one include link, exact range, comment ignored (${linkList.length} link(s))`,
    JSON.stringify(linkList)
  );

  const sxLine = text.split("\n").findIndex((l) => l.includes("#define START_XP"));
  const sxChar = text.split("\n")[sxLine].indexOf("START_XP");
  const sxHover = await client.request("textDocument/hover", {
    textDocument: { uri: fileUri(main) },
    position: { line: sxLine, character: sxChar },
  });
  const sxMd = sxHover?.contents?.value ?? "";
  check(
    sxMd.includes("START_XP") && sxMd.includes("= 5") && sxMd.includes("main.pwn"),
    `constant hover shows value + location (${sxMd.replace(/\n/g, " | ")})`,
    ""
  );

  const fwdLine = text.split("\n").findIndex((l) => l.startsWith("forward "));
  const fwdChar = text.split("\n")[fwdLine].indexOf("OnGameModeInit");
  const pubLine = text.split("\n").findIndex((l) => l.includes("public OnGameModeInit"));
  const fwdPos = { line: fwdLine, character: fwdChar };
  const defRes2 = await client.request("textDocument/definition", {
    textDocument: { uri: fileUri(main) },
    position: fwdPos,
  });
  const defList2 = Array.isArray(defRes2) ? defRes2 : defRes2 ? [defRes2] : [];
  check(
    defList2.length > 0 && defList2[0].range.start.line === pubLine,
    `definition prefers the body over the forward (got ${defList2[0]?.range.start.line}, want ${pubLine})`,
    JSON.stringify(defList2)
  );

  const implRes = await client.request("textDocument/implementation", {
    textDocument: { uri: fileUri(main) },
    position: fwdPos,
  });
  const implList = Array.isArray(implRes) ? implRes : implRes ? [implRes] : [];
  check(
    implList.length === 1 && implList[0].range.start.line === pubLine,
    `implementation returns only the public body (${implList.length} result(s))`,
    JSON.stringify(implList)
  );

  const lenses = await client.request("textDocument/codeLens", {
    textDocument: { uri: fileUri(main) },
  });
  const lensList = Array.isArray(lenses) ? lenses : [];
  check(
    lensList.some((l) => l.command?.command === "editor.action.showReferences" && /reference/.test(l.command.title)),
    `codeLens reference counts (${lensList.length} lens)`,
    JSON.stringify(lensList)
  );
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

    const fs = await import("node:fs");
    const scIdx = text.search(/\bSendClientMessage\b/);
    let scOk = false;
    let scWhy = "anchor missing in main";
    if (scIdx >= 0) {
      const scLine = text.slice(0, scIdx).split("\n").length - 1;
      const scChar = scIdx - (text.lastIndexOf("\n", scIdx) + 1);
      const d = await client.request("textDocument/definition", {
        textDocument: { uri: fileUri(main) },
        position: { line: scLine, character: scChar },
      });
      const list = Array.isArray(d) ? d : d ? [d] : [];
      for (const cand of list) {
        const target = decodeURIComponent(cand.uri.replace(/^file:\/\//, ""));
        let lineText = "";
        try {
          lineText = fs.readFileSync(target, "utf8").split(/\r?\n/)[cand.range.start.line] ?? "";
        } catch {
          continue;
        }
        scWhy = `${target}:${cand.range.start.line + 1}: ${lineText.trim()}`;
        if (/native\s+(?:bool:)?SendClientMessage\s*\(/.test(lineText)) {
          scOk = true;
          break;
        }
      }
    }
    check(scOk, "definition of SendClientMessage resolves to its native declaration", scWhy);

    const fpIdx = text.search(/\bFreezePlayer\b/);
    let fpOk = false;
    let fpWhy = "anchor missing in main";
    let callerGroups = -1;
    let chName = "";
    if (fpIdx >= 0) {
      const fpLine = text.slice(0, fpIdx).split("\n").length - 1;
      const fpChar = fpIdx - (text.lastIndexOf("\n", fpIdx) + 1);
      const r = await client.request("textDocument/references", {
        textDocument: { uri: fileUri(main) },
        position: { line: fpLine, character: fpChar },
        context: { includeDeclaration: true },
      });
      const list = Array.isArray(r) ? r : [];
      const files = new Set(list.map((x) => decodeURIComponent(x.uri.replace(/^file:\/\//, ""))));
      const commentLeak = list.some(
        (x) =>
          decodeURIComponent(x.uri.replace(/^file:\/\//, "")).endsWith("player_update.inc") &&
          x.range.start.line === 20
      );
      fpOk = list.length >= 4 && files.size >= 3 && !commentLeak;
      fpWhy = `${list.length} site(s) in ${files.size} file(s), comment occurrence leaked: ${commentLeak}`;

      const prep = await client.request("textDocument/prepareCallHierarchy", {
        textDocument: { uri: fileUri(main) },
        position: { line: fpLine, character: fpChar },
      });
      const items = Array.isArray(prep) ? prep : [];
      chName = items.length > 0 ? items[0].name : "";
      if (items.length > 0) {
        const inc = await client.request("callHierarchy/incomingCalls", { item: items[0] });
        callerGroups = (Array.isArray(inc) ? inc : []).length;
      }
    }
    check(fpOk, "references of FreezePlayer span files, comments excluded", fpWhy);
    check(
      chName === "FreezePlayer" && callerGroups >= 2,
      `call hierarchy: ${chName} prepared, ${callerGroups} caller group(s)`,
      ""
    );

    const trpgLinks = await client.request("textDocument/documentLink", {
      textDocument: { uri: fileUri(main) },
    });
    const trpgLinkList = Array.isArray(trpgLinks) ? trpgLinks : [];
    check(
      trpgLinkList.some((l) => (l.target ?? "").endsWith("open.mp.inc")),
      `TRPG tabbed angle include links (${trpgLinkList.length} link(s))`,
      JSON.stringify(trpgLinkList.slice(0, 3))
    );

    const wsSyms = await client.request("workspace/symbol", { query: "ChargeMoney" });
    const wsList = Array.isArray(wsSyms) ? wsSyms : [];
    check(
      wsList.some((s) => s.name === "ChargeMoney" && (s.location?.uri ?? "").endsWith(".inc")),
      `workspace symbol search finds ChargeMoney (${wsList.length} hit(s))`,
      JSON.stringify(wsList.slice(0, 2))
    );
  } finally {
    client.kill();
  }
} else {
  console.log("[3] skipped (True Life RPG repo not found)");
}

/* ---------- 4. missing compiler: guidance toast ---------- */
console.log("[4] missing-compiler guidance");
await withSession(
  "good",
  async (client, fixture) => {
    const main = join(fixture, "main.pwn");
    client.notify("textDocument/didOpen", {
      textDocument: { uri: fileUri(main), languageId: "pawn", version: 1, text: (await import("node:fs")).readFileSync(main, "utf8") },
    });
    const want = () =>
      client.messages.some(
        (m) =>
          /openmultiplayer\/compiler\/releases/.test(m.message ?? "") &&
          (m.actions ?? []).some((a) => a.title === "Where to get pawncc")
      );
    const deadline = Date.now() + 10000;
    while (!want() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    check(want(), "missing-pawncc toast names the download source", JSON.stringify(client.messages));
  },
  "no-such-pawncc-xyz"
);

/* ---------- 5. zero-config: vendored compiler auto-detected ---------- */
console.log("[5] zero-config vendored compiler");
if (!existsSync(pawncc)) {
  console.log("  skipped (no reference pawncc available)");
} else {
  const os5 = await import("node:os");
  const fs5 = await import("node:fs");
  const ws = fs5.mkdtempSync(join(os5.tmpdir(), "pawncc-zc-"));
  try {
    fs5.copyFileSync(join(here, "fixtures", "good", "main.pwn"), join(ws, "main.pwn"));
    fs5.copyFileSync(join(here, "fixtures", "good", "helper.inc"), join(ws, "helper.inc"));
    fs5.mkdirSync(join(ws, "tools", "pawnc"), { recursive: true });
    fs5.symlinkSync(pawncc, join(ws, "tools", "pawnc", "pawncc"));
    if (libdir) fs5.symlinkSync(join(libdir, "libpawnc.so"), join(ws, "tools", "pawnc", "libpawnc.so"));
    const client = createClient(join(root, "out", "server", "server.js"));
    try {
      await client.request("initialize", {
        processId: process.pid,
        rootUri: fileUri(ws),
        capabilities: {},
        initializationOptions: {
          pawncc: { executable: "pawncc", mainScript: "", includePaths: [], flags: [], symbols: true, env: {} },
        },
      });
      client.notify("initialized", {});
      const main = join(ws, "main.pwn");
      client.notify("textDocument/didOpen", {
        textDocument: { uri: fileUri(main), languageId: "pawn", version: 1, text: fs5.readFileSync(main, "utf8") },
      });
      const zcDiags = await client.waitForDiagnostics(fileUri(main), 15000);
      check(
        Array.isArray(zcDiags.diagnostics),
        `zero-config compile published (${zcDiags.diagnostics.length} issue(s))`,
        JSON.stringify(zcDiags.diagnostics)
      );
      const zcItems = await client.request("textDocument/completion", {
        textDocument: { uri: fileUri(main) },
        position: { line: 0, character: 0 },
      });
      const zcList = Array.isArray(zcItems) ? zcItems : zcItems?.items ?? [];
      check(
        zcList.some((i) => i.label === "Add"),
        `zero-config symbols indexed (${zcList.length} items)`,
        ""
      );
    } finally {
      client.kill();
    }
  } finally {
    fs5.rmSync(ws, { recursive: true, force: true });
  }
}

console.log(failures === 0 ? "\nSMOKE OK" : `\nSMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
