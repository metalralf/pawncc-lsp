/**
 * pawncc-lsp server entry.
 *
 * Tier 1: diagnostics from a real pawncc run (on open, save, and debounced
 *         on change). Errors in includes are attributed to their own files.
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
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { URI } from "vscode-uri";
import { readdir } from "node:fs/promises";
import { join, extname, basename, resolve } from "node:path";
import { runPawncc, PawnccIssue } from "./compiler";
import { parsePawndoc, discardSymbols, SymbolIndex, FunctionSymbol } from "./pawndoc";
import { buildIndex, SourceIndex, IndexSymbol } from "./indexer";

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
let sourceIndex: SourceIndex | undefined;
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
      signatureHelpProvider: { triggerCharacters: ["(", ","] },
      definitionProvider: true,
      referencesProvider: true,
      documentSymbolProvider: true,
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
        if (sourceIndex) {
          for (const fn of index.functions) {
            const def = sourceIndex.definitions.get(fn.name)?.find((d) => d.kind === "function");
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
  return defs && defs.length > 0 ? defs.map(toLocation) : null;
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
  const out: DocumentSymbol = {
    name: sym.name,
    kind,
    range: { start: { line: startLine, character: 0 }, end: { line: endLine, character: 0 } },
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
  return defs.filter(showInOutline).map(toDocumentSymbol);
});

documents.listen(connection);
connection.listen();
