/**
 * pawncc-lsp server entry.
 *
 * Tier 1: diagnostics from a real pawncc run (on open, save, and debounced
 *         on change). Errors in includes are attributed to their own files.
 * Tier 2a: completion + hover from the `-r` pawndoc symbol dump.
 * Tier 2b (TODO): goto-def / references via a line indexer.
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
  Diagnostic,
  DiagnosticSeverity,
  Range,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { URI } from "vscode-uri";
import { readdir } from "node:fs/promises";
import { join, extname, basename, resolve } from "node:path";
import { runPawncc, PawnccIssue } from "./compiler";
import { parsePawndoc, discardSymbols, SymbolIndex, FunctionSymbol } from "./pawndoc";

interface PawnccSettings {
  executable: string;
  mainScript: string;
  includePaths: string[];
  flags: string[];
  debounceMs: number;
  symbols: boolean;
  env: Record<string, string>;
}

const DEFAULTS: PawnccSettings = {
  executable: "pawncc",
  mainScript: "",
  includePaths: [],
  flags: [],
  debounceMs: 1500,
  symbols: true,
  env: {},
};

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

let settings: PawnccSettings = { ...DEFAULTS };
let workspaceRoot = process.cwd();
let index: SymbolIndex | undefined;
let validateTimer: NodeJS.Timeout | undefined;
let running = false;
let queued = false;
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
    const entries = await readdir(workspaceRoot);
    const pwn = entries.filter((e) => extname(e).toLowerCase() === ".pwn").sort();
    return pwn[0];
  } catch {
    return undefined;
  }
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
    const mainScript = await detectMainScript();
    if (!mainScript) {
      connection.console.log(`[pawncc-lsp] no .pwn found in ${workspaceRoot}; skipping (${trigger})`);
      return;
    }
    const includePaths = await detectIncludePaths();
    const result = await runPawncc({
      executable: settings.executable,
      cwd: workspaceRoot,
      mainScript,
      includePaths,
      flags: settings.flags,
      withSymbols: settings.symbols,
      env: settings.env,
    });

    // Refresh the symbol index when the compiler produced one.
    if (result.symbolsPath) {
      try {
        index = await parsePawndoc(result.symbolsPath);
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
  } finally {
    running = false;
    if (queued) {
      queued = false;
      void validate("queued");
    }
  }
}

function scheduleValidate(trigger: string): void {
  if (settings.debounceMs <= 0 && trigger === "change") return;
  if (validateTimer) clearTimeout(validateTimer);
  const delay = trigger === "change" ? Math.max(250, settings.debounceMs) : 0;
  validateTimer = setTimeout(() => void validate(trigger), delay);
}

documents.onDidOpen((e) => scheduleValidate("open"));
documents.onDidSave((e) => scheduleValidate("save"));
documents.onDidChangeContent((e) => scheduleValidate("change"));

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
    items.push({
      label: fn.name,
      kind: CompletionItemKind.Function,
      detail: fn.syntax,
      filterText: fn.name,
      documentation: fn.library ? `library: ${fn.library}` : undefined,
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

connection.onHover((params: TextDocumentPositionParams): Hover | null => {
  if (!index) return null;
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const word = wordAt(doc, params.position);
  if (!word) return null;
  const fn = index.functions.find((f) => f.name === word);
  if (!fn) return null;
  const lines: string[] = ["```pawn", fn.syntax, "```"];
  if (fn.returnTag) lines.push("", `returns: \`${fn.returnTag}\``);
  if (fn.params.length > 0) {
    lines.push("", "**params**");
    for (const p of fn.params) {
      lines.push(`- \`${p.name}\`${p.info ? `: ${p.info}` : ""}`);
    }
  }
  if (fn.referrers.length > 0) {
    lines.push("", `referenced by ${fn.referrers.length} symbol(s), e.g. ${fn.referrers.slice(0, 3).join(", ")}`);
  }
  return { contents: { kind: "markdown", value: lines.join("\n") } };
});

documents.listen(connection);
connection.listen();
