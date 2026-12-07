/**
 * pawncc-lsp server entry.
 *
 * Tier 1: diagnostics from a real pawncc run (on open, save, and external
 *         file changes). Errors in includes are attributed to their own files.
 *         Both the compiler and the line index read from DISK, so unsaved
 *         buffer edits never trigger a recompile (they could only recompile
 *         unchanged bytes — save is the source of truth).
 * Tier 2a: completion + hover from the `-r` pawndoc symbol dump.
 * Tier 2b: goto-def / find-references / document symbols from the line index.
 */
import {
  createConnection,
  TextDocuments,
  ProposedFeatures,
  InitializeParams,
  TextDocumentSyncKind,
  CompletionItem,
  CompletionItemKind,
  Hover,
  TextDocumentPositionParams,
  SignatureHelp,
  SignatureInformation,
  Diagnostic,
  DiagnosticSeverity,
  Range,
  Location,
  DocumentSymbol,
  SymbolKind,
  CodeAction,
  CodeActionKind,
  CallHierarchyItem,
  CallHierarchyIncomingCall,
  ColorInformation,
  DocumentLink,
  SymbolInformation,
  CodeLens,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { URI } from "vscode-uri";
import { readdir, stat } from "node:fs/promises";
import { join, extname, relative, dirname, isAbsolute } from "node:path";
import { runPawncc, PawnccIssue, sweepStaleSymbolDirs } from "./compiler";
import { parsePawndoc, discardSymbols, SymbolIndex } from "./pawndoc";
import { buildIndex, collectSourceFiles, stripCode, SourceIndex, IndexSymbol } from "./indexer";

interface PawnccSettings {
  executable: string;
  mainScript: string;
  includePaths: string[];
  flags: string[];
  symbols: boolean;
  env: Record<string, string>;
}

const DEFAULTS: PawnccSettings = {
  executable: "pawncc",
  mainScript: "",
  includePaths: [],
  flags: [],
  symbols: true,
  env: {},
};

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

let settings: PawnccSettings = { ...DEFAULTS };
let workspaceRoot = process.cwd();
let index: SymbolIndex | undefined;
let sourceIndex: SourceIndex | undefined;
let validateTimer: NodeJS.Timeout | undefined;
let running = false;
let queued = false;
let lastCompileErrorToast = 0;
/** uri -> diagnostics from the last publish, so stale files can be cleared. */
const lastPublished = new Map<string, Diagnostic[]>();

connection.onInitialize((params: InitializeParams) => {
  if (params.workspaceFolders && params.workspaceFolders.length > 0) {
    workspaceRoot = URI.parse(params.workspaceFolders[0].uri).fsPath;
  } else if (params.rootUri) {
    workspaceRoot = URI.parse(params.rootUri).fsPath;
  }
  const init = (params.initializationOptions ?? {}) as Partial<{ pawncc: Partial<PawnccSettings> }>;
  if (init.pawncc) settings = { ...settings, ...init.pawncc };
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: { triggerCharacters: ["."] },
      hoverProvider: true,
      signatureHelpProvider: { triggerCharacters: ["(", ","] },
      definitionProvider: true,
      referencesProvider: true,
      documentSymbolProvider: true,
      codeActionProvider: true,
      callHierarchyProvider: true,
      documentColorProvider: true,
      documentLinkProvider: { resolveProvider: false },
      implementationProvider: true,
      workspaceSymbolProvider: true,
      codeLensProvider: { resolveProvider: false },
    },
  };
});

connection.onDidChangeConfiguration((change) => {
  const s = (change.settings as any)?.pawncc;
  if (s) settings = { ...settings, ...s };
});

async function detectMainScript(): Promise<string | undefined> {
  if (settings.mainScript) return settings.mainScript;
  try {
    const files = await collectSourceFiles(workspaceRoot);
    const pwns = files.filter((f) => extname(f).toLowerCase() === ".pwn");
    if (pwns.length === 0) return undefined;
    pwns.sort((a, b) => {
      const da = relative(workspaceRoot, a).split("/").length;
      const db = relative(workspaceRoot, b).split("/").length;
      return da - db || a.localeCompare(b);
    });
    return relative(workspaceRoot, pwns[0]);
  } catch {
    return undefined;
  }
}

/** Workspace-relative layouts where projects vendor a pawncc (observed: True Life RPG tools/pawnc). */
const EXECUTABLE_CANDIDATES = ["tools/pawnc/pawncc", "pawnc/bin/pawncc", "pawnc/pawncc"];

async function isRunnableFile(p: string): Promise<boolean> {
  try {
    const st = await stat(p);
    return st.isFile() && (process.platform === "win32" || (st.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

async function existsFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

async function detectExecutable(): Promise<string> {
  if (settings.executable !== DEFAULTS.executable) return settings.executable;
  for (const rel of EXECUTABLE_CANDIDATES) {
    for (const p of [join(workspaceRoot, rel), join(workspaceRoot, `${rel}.exe`)]) {
      if (await isRunnableFile(p)) return p;
    }
  }
  return DEFAULTS.executable;
}

/** Auto-set LD_LIBRARY_PATH when the resolved compiler sits next to its libpawnc. */
async function resolveEnv(executable: string): Promise<Record<string, string>> {
  const env = { ...settings.env };
  if (env.LD_LIBRARY_PATH || !isAbsolute(executable)) return env;
  const dir = dirname(executable);
  if ((await existsFile(join(dir, "libpawnc.so"))) || (await existsFile(join(dir, "libpawnc.dylib")))) {
    env.LD_LIBRARY_PATH = dir;
  }
  return env;
}

async function detectIncludePaths(): Promise<string[]> {
  if (settings.includePaths.length > 0) return settings.includePaths;
  const candidates = ["openmp-include", "includes", "qawno/include"];
  const found: string[] = [];
  for (const c of candidates) {
    try {
      await readdir(join(workspaceRoot, c));
      found.push(c);
    } catch {
      /* not present */
    }
  }
  return found;
}

function issueToDiagnostic(issue: PawnccIssue): Diagnostic {
  const uri = URI.file(issue.file).toString();
  const doc = documents.get(uri);
  let endChar = 1;
  if (doc) {
    const text = doc.getText();
    const lines = text.split(/\r?\n/);
    const line = lines[issue.line - 1];
    endChar = line !== undefined ? Math.max(1, line.length) : 1;
  }
  const range: Range = {
    start: { line: Math.max(0, issue.line - 1), character: 0 },
    end: { line: Math.max(0, issue.line - 1), character: endChar },
  };
  return {
    range,
    severity: issue.severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
    code: issue.code,
    source: "pawncc",
    message: issue.message,
  };
}

async function validate(trigger: string): Promise<void> {
  if (running) {
    queued = true;
    return;
  }
  running = true;
  try {
    const indexStarted = Date.now();
    sourceIndex = await buildIndex(workspaceRoot);
    connection.console.log(
      `[pawncc-lsp] source index: ${sourceIndex.files} files, ${sourceIndex.definitions.size} names in ${
        Date.now() - indexStarted
      }ms (${trigger})`
    );
    const mainScript = await detectMainScript();
    if (!mainScript) {
      connection.console.log(`[pawncc-lsp] no .pwn found in ${workspaceRoot}; skipping (${trigger})`);
      return;
    }
    const executable = await detectExecutable();
    connection.console.log(`[pawncc-lsp] compiling ${mainScript} with ${executable} (${trigger})`);
    const includePaths = await detectIncludePaths();
    const result = await runPawncc({
      executable,
      cwd: workspaceRoot,
      mainScript,
      includePaths,
      flags: settings.flags,
      withSymbols: settings.symbols,
      env: await resolveEnv(executable),
    });

    // Refresh the symbol index when the compiler produced one.
    if (result.symbolsPath) {
      try {
        index = await parsePawndoc(result.symbolsPath);
        if (sourceIndex) {
          for (const fn of index.functions) {
            const fnDefs = sourceIndex.definitions.get(fn.name) ?? [];
            const def =
              fnDefs.find((d) => d.kind === "function" && d.endLine > d.line) ??
              fnDefs.find((d) => d.kind === "function");
            if (def) {
              fn.line = def.line;
              fn.file = def.file;
            }
          }
        }
        connection.console.log(
          `[pawncc-lsp] indexed ${index.functions.length} functions, ` +
            `${index.constants.size} constants, ${index.enums.size} enums in ${result.elapsedMs}ms (${trigger})`
        );
      } finally {
        await discardSymbols(result.symbolsPath);
      }
    } else {
      connection.console.log(`[pawncc-lsp] compile ${trigger}: ${result.issues.length} issue(s) in ${result.elapsedMs}ms (no symbols)`);
    }

    // Group issues per file and publish (clearing files that became clean).
    const byUri = new Map<string, Diagnostic[]>();
    for (const issue of result.issues) {
      const uri = URI.file(issue.file).toString();
      const arr = byUri.get(uri) ?? [];
      arr.push(issueToDiagnostic(issue));
      byUri.set(uri, arr);
    }
    const openUris = new Set(documents.all().map((d) => d.uri));
    const uris = new Set<string>([...byUri.keys(), ...lastPublished.keys(), ...openUris]);
    for (const uri of uris) {
      const diags = byUri.get(uri) ?? [];
      connection.sendDiagnostics({ uri, diagnostics: diags });
      if (diags.length > 0) lastPublished.set(uri, diags);
      else lastPublished.delete(uri);
    }
  } catch (err) {
    connection.console.error(`[pawncc-lsp] validate failed: ${String(err)}`);
    connection.console.error(
      "[pawncc-lsp] No usable pawncc? Get one from https://github.com/openmultiplayer/compiler/releases " +
        "(or build github.com/pawn-lang/compiler, or use Qawno), or point pawncc.executable at your compiler."
    );
    const now = Date.now();
    if (now - lastCompileErrorToast > 60_000) {
      lastCompileErrorToast = now;
      void connection.window
        .showErrorMessage(
          `pawncc-lsp: compile failed — ${String(err)}. No pawncc found — install from https://github.com/openmultiplayer/compiler/releases or set pawncc.executable.`,
          { title: "Where to get pawncc" }
        )
        .then((choice) => {
          if (choice?.title === "Where to get pawncc") {
            void connection.window.showDocument({
              uri: "https://github.com/openmultiplayer/compiler/releases",
              external: true,
            });
          }
        });
    }
  } finally {
    running = false;
    if (queued) {
      queued = false;
      void validate("queued");
    }
  }
}

function scheduleValidate(trigger: string): void {
  if (validateTimer) clearTimeout(validateTimer);
  const delay = trigger === "external" ? 500 : 0;
  validateTimer = setTimeout(() => void validate(trigger), delay);
}

documents.onDidOpen(() => scheduleValidate("open"));
documents.onDidSave(() => scheduleValidate("save"));
connection.onDidChangeWatchedFiles((params) => {
  if (params.changes.some((c) => /\.(pwn|inc)$/i.test(c.uri))) scheduleValidate("external");
});

/* ---------------- Tier 2a: completion + hover ---------------- */

function wordAt(doc: TextDocument, pos: { line: number; character: number }): string {
  const line = doc.getText().split(/\r?\n/)[pos.line] ?? "";
  const isWord = (c: string) => /[A-Za-z0-9_]/.test(c);
  let start = pos.character;
  while (start > 0 && isWord(line[start - 1])) start--;
  let end = pos.character;
  while (end < line.length && isWord(line[end])) end++;
  return line.slice(start, end);
}

connection.onCompletion((params: TextDocumentPositionParams): CompletionItem[] => {
  if (!index) return [];
  const word = wordAt(documents.get(params.textDocument.uri)!, params.position);
  const needle = word.toLowerCase();
  const items: CompletionItem[] = [];
  for (const fn of index.functions) {
    if (needle && !fn.name.toLowerCase().includes(needle)) continue;
    const docMd = fn.doc ? pawndocToMarkdown(fn.doc) : "";
    items.push({
      label: fn.name,
      kind: CompletionItemKind.Function,
      detail: fn.syntax,
      filterText: fn.name,
      documentation:
        docMd || fn.library
          ? { kind: "markdown", value: [docMd, fn.library ? `library: ${fn.library}` : ""].filter(Boolean).join("\n\n") }
          : undefined,
    });
  }
  if (needle.length >= 2) {
    for (const [name, c] of index.constants) {
      if (!name.toLowerCase().includes(needle)) continue;
      items.push({
        label: name,
        kind: CompletionItemKind.Constant,
        detail: c.value !== undefined ? `= ${c.value}` : "constant",
      });
    }
  }
  return items;
});

/** Render raw pawndoc XML fragments (summary/remarks/param text) as hover markdown. */
function pawndocToMarkdown(raw: string): string {
  return raw
    .replace(/<\/?(?:summary|remarks|para)>/g, "\n")
    .replace(/<c>([\s\S]*?)<\/c>/g, "`$1`")
    .replace(/<code>([\s\S]*?)<\/code>/g, "`$1`")
    .replace(/<b>([\s\S]*?)<\/b>/g, "**$1**")
    .replace(/<i>([\s\S]*?)<\/i>/g, "*$1*")
    .replace(/<br\s*\/?>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

connection.onHover((params: TextDocumentPositionParams): Hover | null => {
  if (!index && !sourceIndex) return null;
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const word = wordAt(doc, params.position);
  if (!word) return null;
  const lines: string[] = [];
  const defs = sourceIndex?.definitions.get(word) ?? [];
  const fn = index?.functions.find((f) => f.name === word);
  if (fn) {
    lines.push("```pawn", fn.syntax, "```");
    if (fn.doc) lines.push("", pawndocToMarkdown(fn.doc));
    if (fn.returnTag) lines.push("", `returns: \`${fn.returnTag}\``);
    if (fn.params.length > 0) {
      lines.push("", "**params**");
      for (const p of fn.params) {
        const pdoc = p.doc ? pawndocToMarkdown(p.doc).replace(/\n+/g, " ") : "";
        lines.push(`- \`${p.name}\`${p.info ? `: ${p.info}` : ""}${pdoc ? ` — ${pdoc}` : ""}`);
      }
    }
    if (fn.referrers.length > 0) {
      lines.push("", `referenced by ${fn.referrers.length} symbol(s), e.g. ${fn.referrers.slice(0, 3).join(", ")}`);
    }
  } else {
    const con = index?.constants.get(word);
    const enm = index?.enums.get(word);
    const defineDef = defs.find((d) => d.kind === "define" && d.value);
    if (con) {
      lines.push("```pawn", `${word}${con.tag ? ` (${con.tag})` : ""} = ${con.value ?? "?"}`, "```");
    } else if (defineDef?.value) {
      lines.push("```pawn", `${word} = ${defineDef.value}`, "```");
    } else if (enm) {
      lines.push(`**enum \`${word}\`**`);
      const names = enm.slice(0, 12).map((m) => m.name);
      if (names.length > 0) lines.push("", names.map((n) => `- \`${n}\``).join("\n"));
      if (enm.length > names.length) lines.push(`- … ${enm.length - names.length} more`);
    }
  }
  const locs = [...new Set(defs.slice(0, 5).map((d) => `${relative(workspaceRoot, d.file)}:${d.line}`))];
  if (locs.length > 0) {
    lines.push("", `defined in ${locs.map((l) => `\`${l}\``).join(", ")}`);
  }
  if (lines.length === 0) return null;
  return { contents: { kind: "markdown", value: lines.join("\n") } };
});

connection.onSignatureHelp((params: TextDocumentPositionParams): SignatureHelp | null => {
  if (!index) return null;
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const text = doc.getText();
  const offset = doc.offsetAt(params.position);
  let depth = 0;
  let commas = 0;
  let paren = -1;
  for (let i = offset - 1; i >= 0; i--) {
    const c = text[i];
    if (c === ")") depth++;
    else if (c === "(") {
      if (depth === 0) {
        paren = i;
        break;
      }
      depth--;
    } else if (c === "," && depth === 0) commas++;
    else if (c === ";" || c === "{" || c === "}") break;
  }
  if (paren < 0) return null;
  let end = paren;
  while (end > 0 && /\s/.test(text[end - 1])) end--;
  let start = end;
  while (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1])) start--;
  const word = text.slice(start, end);
  if (!word) return null;
  const fn = index.functions.find((f) => f.name === word);
  if (!fn) return null;
  const parameters = fn.params.map((p) => ({ label: p.name }));
  const signature: SignatureInformation = { label: fn.syntax, parameters };
  if (fn.library) signature.documentation = `library: ${fn.library}`;
  return {
    signatures: [signature],
    activeSignature: 0,
    activeParameter: parameters.length > 0 ? Math.min(commas, parameters.length - 1) : 0,
  };
});

/* ---------------- Tier 2b: definition / references / document symbols ---------------- */

function toLocation(sym: IndexSymbol): Location {
  return {
    uri: URI.file(sym.file).toString(),
    range: {
      start: { line: sym.line - 1, character: sym.col },
      end: { line: sym.line - 1, character: sym.col + sym.name.length },
    },
  };
}

connection.onDefinition((params: TextDocumentPositionParams): Location[] | null => {
  if (!sourceIndex) return null;
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const word = wordAt(doc, params.position);
  if (!word) return null;
  const defs = sourceIndex.definitions.get(word);
  if (!defs || defs.length === 0) return null;
  return [...defs]
    .sort((a, b) => Number(b.endLine > b.line) - Number(a.endLine > a.line))
    .map(toLocation);
});

connection.onImplementation((params: TextDocumentPositionParams): Location[] | null => {
  if (!sourceIndex) return null;
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const word = wordAt(doc, params.position);
  if (!word) return null;
  const defs = sourceIndex.definitions.get(word) ?? [];
  const bodies = defs.filter((d) => d.kind === "function" && !d.declaration);
  return (bodies.length > 0 ? bodies : defs).map(toLocation);
});

connection.onReferences((params) => {
  if (!sourceIndex) return null;
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const word = wordAt(doc, params.position);
  if (!word) return null;
  const occs = sourceIndex.occurrences.get(word);
  if (!occs || occs.length === 0) return null;
  let excluded: Set<string> | undefined;
  if (!params.context.includeDeclaration) {
    excluded = new Set((sourceIndex.definitions.get(word) ?? []).map((d) => `${d.file}:${d.line}`));
  }
  return occs
    .filter((o) => !excluded?.has(`${o.file}:${o.line}`))
    .map((o) => ({
      uri: URI.file(o.file).toString(),
      range: {
        start: { line: o.line - 1, character: o.col },
        end: { line: o.line - 1, character: o.col + word.length },
      },
    }));
});

function showInOutline(sym: IndexSymbol): boolean {
  if (sym.kind === "member") return false;
  if (sym.kind === "variable") return sym.depth === 0 && !sym.inFunction;
  return true;
}

function toDocumentSymbol(sym: IndexSymbol): DocumentSymbol {
  const kind =
    sym.kind === "function"
      ? SymbolKind.Function
      : sym.kind === "define"
        ? SymbolKind.Constant
        : sym.kind === "enum"
          ? SymbolKind.Enum
          : sym.kind === "member"
            ? SymbolKind.EnumMember
            : SymbolKind.Variable;
  const startLine = sym.line - 1;
  const endLine = Math.max(startLine, sym.endLine - 1);
  const singleLine = endLine === startLine;
  const out: DocumentSymbol = {
    name: sym.name,
    kind,
    range: {
      start: { line: startLine, character: 0 },
      end: singleLine
        ? { line: startLine, character: sym.col + sym.name.length }
        : { line: endLine, character: 0 },
    },
    selectionRange: {
      start: { line: startLine, character: sym.col },
      end: { line: startLine, character: sym.col + sym.name.length },
    },
  };
  if (sym.members && sym.members.length > 0) out.children = sym.members.map(toDocumentSymbol);
  return out;
}

connection.onDocumentSymbol((params): DocumentSymbol[] => {
  if (!sourceIndex) return [];
  const file = URI.parse(params.textDocument.uri).fsPath;
  const defs = sourceIndex.byFile.get(file);
  if (!defs) return [];
  const bodyNames = new Set(defs.filter((d) => d.kind === "function" && !d.declaration).map((d) => d.name));
  return defs
    .filter((s) => showInOutline(s))
    .filter((s) => !(s.kind === "function" && s.declaration && bodyNames.has(s.name)))
    .map(toDocumentSymbol);
});

/* ---------------- Quick fixes (anchored on pawncc diagnostics) ---------------- */

connection.onCodeAction((params): CodeAction[] => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  const lines = doc.getText().split(/\r?\n/);
  const uri = params.textDocument.uri;
  const actions: CodeAction[] = [];
  const lineEdit = (title: string, diag: Diagnostic, line: number, start: number, end: number, newText: string): void => {
    actions.push({
      title,
      kind: CodeActionKind.QuickFix,
      diagnostics: [diag],
      edit: {
        changes: {
          [uri]: [
            {
              range: { start: { line, character: start }, end: { line, character: end } },
              newText,
            },
          ],
        },
      },
    });
  };
  for (const diag of params.context.diagnostics) {
    const code = typeof diag.code === "string" ? diag.code : "";
    const line = diag.range.start.line;
    const text = lines[line] ?? "";
    if (code === "017") {
      const m = /undefined symbol "([^"]+)"; did you mean "([^"]+)"\?/.exec(diag.message);
      if (m) {
        const idx = text.indexOf(m[1]);
        if (idx >= 0) lineEdit(`Replace with "${m[2]}"`, diag, line, idx, idx + m[1].length, m[2]);
      }
    } else if (code === "203" || code === "204") {
      const m = /: "([^"]+)"\s*$/.exec(diag.message);
      if (m) {
        const name = m[1];
        const decl = new RegExp(`^\\s*new\\s+${name}\\b(?:\\s*\\[[^\\]]*\\])?\\s*(?:=\\s*[^,;]*)?;\\s*$`);
        if (decl.test(text)) {
          const end = line + 1 < lines.length ? { line: line + 1, character: 0 } : { line, character: text.length };
          actions.push({
            title: `Remove unused variable "${name}"`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diag],
            edit: {
              changes: {
                [uri]: [{ range: { start: { line, character: 0 }, end }, newText: "" }],
              },
            },
          });
        }
      }
    } else if (code === "235") {
      const m = /symbol "([^"]+)"/.exec(diag.message);
      if (m) {
        const name = m[1];
        const pm = new RegExp(`^\\s*public\\s+${name}\\s*\\(([^)]*)\\)`).exec(text);
        if (pm && !pm[1].includes("=")) {
          const indent = (text.match(/^\s*/) ?? [""])[0];
          const paramList = pm[1].trim();
          lineEdit(`Add forward declaration for "${name}"`, diag, line, 0, 0, `${indent}forward ${name}(${paramList});\n`);
        }
      }
    }
  }
  return actions;
});

/* ---------------- Call hierarchy (incoming calls only) ---------------- */

function toCallHierarchyItem(d: IndexSymbol): CallHierarchyItem {
  return {
    name: d.name,
    kind: SymbolKind.Function,
    uri: URI.file(d.file).toString(),
    range: { start: { line: d.line - 1, character: 0 }, end: { line: d.endLine - 1, character: 0 } },
    selectionRange: {
      start: { line: d.line - 1, character: d.col },
      end: { line: d.line - 1, character: d.col + d.name.length },
    },
  };
}

connection.languages.callHierarchy.onPrepare((params): CallHierarchyItem[] | null => {
  if (!sourceIndex) return null;
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const word = wordAt(doc, params.position);
  if (!word) return null;
  const defs = (sourceIndex.definitions.get(word) ?? []).filter((d) => d.kind === "function");
  return defs.length > 0 ? defs.map(toCallHierarchyItem) : null;
});

connection.languages.callHierarchy.onIncomingCalls((params): CallHierarchyIncomingCall[] => {
  if (!sourceIndex) return [];
  const target = params.item.name;
  const defs = (sourceIndex.definitions.get(target) ?? []).filter((d) => d.kind === "function");
  if (defs.length !== 1) return [];
  const occs = sourceIndex.occurrences.get(target) ?? [];
  const groups = new Map<string, { def: IndexSymbol; ranges: Range[] }>();
  for (const o of occs) {
    if (!o.isCall || !o.enclosing || o.enclosing === target) continue;
    const key = `${o.file}\u0000${o.enclosing}`;
    let group = groups.get(key);
    if (!group) {
      const caller = (sourceIndex.definitions.get(o.enclosing) ?? []).find(
        (d) => d.kind === "function" && d.file === o.file && d.line <= o.line && d.endLine >= o.line
      );
      if (!caller) continue;
      group = { def: caller, ranges: [] };
      groups.set(key, group);
    }
    group.ranges.push({
      start: { line: o.line - 1, character: o.col },
      end: { line: o.line - 1, character: o.col + target.length },
    });
  }
  return [...groups.values()].map((g) => ({ from: toCallHierarchyItem(g.def), fromRanges: g.ranges }));
});

/* ---------------- Document colors (0xRRGGBBAA / {RRGGBB} literals) ---------------- */

connection.onDocumentColor((params): ColorInformation[] => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  const out: ColorInformation[] = [];
  const lines = doc.getText().split(/\r?\n/);
  const push = (line: number, at: number, len: number, hex: string, alpha: number): void => {
    const body = hex.length === 8 ? hex.slice(2) : hex;
    out.push({
      range: { start: { line, character: at }, end: { line, character: at + len } },
      color: {
        red: parseInt(body.slice(0, 2), 16) / 255,
        green: parseInt(body.slice(2, 4), 16) / 255,
        blue: parseInt(body.slice(4, 6), 16) / 255,
        alpha,
      },
    });
  };
  for (let line = 0; line < lines.length; line++) {
    const text = lines[line];
    for (const m of text.matchAll(/\{([0-9A-Fa-f]{6})\}/g)) {
      push(line, m.index ?? 0, m[0].length, m[1], 1);
    }
    for (const m of text.matchAll(/0x([0-9A-Fa-f]{8}|[0-9A-Fa-f]{6})(?![0-9A-Fa-f])/g)) {
      push(line, m.index ?? 0, m[0].length, m[1], m[1].length === 8 ? parseInt(m[1].slice(0, 2), 16) / 255 : 1);
    }
  }
  return out;
});

/* ---------------- Include links (click a #include, open the file) ---------------- */

connection.onDocumentLinks(async (params): Promise<DocumentLink[]> => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  const text = doc.getText();
  const cleanedLines = stripCode(text).split(/\r?\n/);
  const lines = text.split(/\r?\n/);
  const docDir = dirname(URI.parse(params.textDocument.uri).fsPath);
  const includePaths = (await detectIncludePaths()).map((p) => (isAbsolute(p) ? p : join(workspaceRoot, p)));
  const links: DocumentLink[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^[ \t]*#(?:try)?include\s+(?:"([^"]+)"|<([^>]+)>)/.exec(lines[i]);
    if (!m) continue;
    if (cleanedLines[i]?.[m.index] !== "#") continue;
    const un = m[1] ?? m[2];
    const raw = un.trim();
    if (!raw) continue;
    const close = m.index + m[0].length - 1;
    const lead = un.length - un.trimStart().length;
    const at = close - un.length + lead;
    const bases = isAbsolute(raw)
      ? [raw]
      : m[1] === undefined
        ? includePaths.map((p) => join(p, raw))
        : [join(docDir, raw), ...includePaths.map((p) => join(p, raw)), join(workspaceRoot, raw)];
    // The compiler also tries the name with ".inc" appended (e.g. <open.mp> → open.mp.inc).
    const candidates = [...bases, ...bases.map((c) => `${c}.inc`)];
    let resolved: string | undefined;
    for (const c of candidates) {
      if (await existsFile(c)) {
        resolved = c;
        break;
      }
    }
    if (!resolved) continue;
    links.push({
      range: { start: { line: i, character: at }, end: { line: i, character: at + raw.length } },
      target: URI.file(resolved).toString(),
      tooltip: `Open ${relative(workspaceRoot, resolved)}`,
    });
  }
  return links;
});

/* ---------------- Workspace symbols (Ctrl+T) + CodeLens reference counts ---------------- */

connection.onWorkspaceSymbol((params) => {
  if (!sourceIndex) return [];
  const query = params.query.trim().toLowerCase();
  const out: SymbolInformation[] = [];
  for (const [name, defs] of sourceIndex.definitions) {
    if (query && !name.toLowerCase().includes(query)) continue;
    for (const d of defs) {
      if (d.kind === "variable" && (d.inFunction || d.depth > 0)) continue;
      out.push({
        name,
        kind:
          d.kind === "function"
            ? SymbolKind.Function
            : d.kind === "define"
              ? SymbolKind.Constant
              : d.kind === "enum"
                ? SymbolKind.Enum
                : d.kind === "member"
                  ? SymbolKind.Field
                  : SymbolKind.Variable,
        location: toLocation(d),
        containerName: relative(workspaceRoot, d.file),
      });
      if (out.length >= 500) return out;
    }
  }
  return out;
});

connection.onCodeLens((params) => {
  if (!sourceIndex) return [];
  const file = URI.parse(params.textDocument.uri).fsPath;
  const defs = sourceIndex.byFile.get(file);
  if (!defs) return [];
  const bodyNames = new Set(defs.filter((d) => d.kind === "function" && !d.declaration).map((d) => d.name));
  const out: CodeLens[] = [];
  for (const d of defs) {
    if (d.kind !== "function" || !showInOutline(d)) continue;
    if (d.declaration && bodyNames.has(d.name)) continue;
    const occs = sourceIndex.occurrences.get(d.name) ?? [];
    const defLines = new Set((sourceIndex.definitions.get(d.name) ?? []).map((x) => `${x.file}:${x.line}`));
    const usages = occs.filter((o) => !defLines.has(`${o.file}:${o.line}`));
    out.push({
      range: {
        start: { line: d.line - 1, character: d.col },
        end: { line: d.line - 1, character: d.col + d.name.length },
      },
      command: {
        title: usages.length === 1 ? "1 reference" : `${usages.length} references`,
        command: "editor.action.showReferences",
        arguments: [
          URI.file(d.file).toString(),
          { line: d.line - 1, character: d.col },
          occs.map((o) => ({
            uri: URI.file(o.file).toString(),
            range: {
              start: { line: o.line - 1, character: o.col },
              end: { line: o.line - 1, character: o.col + d.name.length },
            },
          })),
        ],
      },
    });
  }
  return out;
});

documents.listen(connection);
void sweepStaleSymbolDirs();
connection.listen();
