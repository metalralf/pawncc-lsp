/**
 * Line indexer (tier 2b): comment/string-aware scan of every *.pwn/*.inc
 * under the workspace root. Feeds textDocument/definition, /references and
 * /documentSymbol, and back-fills FunctionSymbol.line/.file from the -r dump.
 *
 * Data contract:
 *  - stripCode() returns text of identical length with comments and string/
 *    character literals blanked to spaces (newlines preserved), so line and
 *    column math computed on the cleaned text maps 1:1 onto the original file.
 *  - buildIndex() returns
 *      definitions: name -> sites (kind, file, 1-based line, 0-based column of
 *        the name, inclusive end line, brace depth, inFunction flag),
 *      occurrences:  name -> (file, line, col) where the identifier appears as
 *        code, deduplicated per file+line, ordered by file then position,
 *      byFile:       file -> its own definitions, for document outlines.
 *  - Spans are brace-matched on cleaned text; a macro body with unbalanced
 *    braces would drift the depth of the rest of that file (none observed in
 *    the reference gamemode).
 *  - Definitions are keyword-anchored (stock/public/forward/native/static,
 *    CMD:, #define, enum, new/const/static declarations), so macro call sites
 *    like NEED_ADMIN(playerid, 1, "...") are occurrences, never definitions.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export type IndexSymbolKind = "function" | "define" | "enum" | "member" | "variable";

export interface IndexSymbol {
  name: string;
  kind: IndexSymbolKind;
  /** Absolute path. */
  file: string;
  /** 1-based. */
  line: number;
  /** 0-based column of the name. */
  col: number;
  /** 1-based inclusive last line of the span. */
  endLine: number;
  /** Brace depth at the definition (0 = file scope). */
  depth: number;
  /** True inside a function/forward span (params, locals). */
  inFunction: boolean;
  /** Set for function declarations whose span ended at `;` (forward/native). */
  declaration?: true;
  /** Replacement text for #define symbols (trimmed, capped at 160 chars). */
  value?: string;
  /** Enum children when kind === "enum". */
  members?: IndexSymbol[];
}

export interface Occurrence {
  file: string;
  /** 1-based line. */
  line: number;
  /** 0-based column of the name. */
  col: number;
  /** True when the next code character after the name is "(". */
  isCall: boolean;
  /** Name of the function span containing the occurrence, if any. */
  enclosing?: string;
}

export interface SourceIndex {
  definitions: Map<string, IndexSymbol[]>;
  occurrences: Map<string, Occurrence[]>;
  byFile: Map<string, IndexSymbol[]>;
  /** Number of files scanned. */
  files: number;
}

interface RawDef {
  /** Match start (boundary char or keyword). */
  pos: number;
  /** Absolute offset of the name in cleaned text. */
  nameStart: number;
  name: string;
  kind: IndexSymbolKind;
  /** Exclusive end of the brace/semicolon span, when the kind has one. */
  spanEnd?: number;
  /** True when the span terminated at a semicolon (declaration, no body). */
  declaration?: boolean;
  depth?: number;
  inFunction?: boolean;
}

const SKIP_DIRS = new Set([".git", "node_modules", "out"]);
const FILE_RE = /\.(pwn|inc)$/i;

const FN_RE =
  /(?:^|[\s;{})])(?:(?:static\s+)?(?:stock|public|forward|native)|static)\s+(?:[A-Za-z_][A-Za-z0-9_]*:\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
const CMD_RE = /(?:^|[\s;{})])(?:[A-Za-z_][A-Za-z0-9_]*)?CMD:([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
const DEFINE_RE = /^[ \t]*#define[ \t]+([A-Za-z_][A-Za-z0-9_]*)/gm;
const ENUM_RE = /(?:^|[\s;{})])enum\s+(?:[A-Za-z_][A-Za-z0-9_]*:\s*)?([A-Za-z_][A-Za-z0-9_]*)/g;
const NEW_RE = /\bnew\s+([A-Za-z_][A-Za-z0-9_]*)/g;
const CONST_RE = /\bconst\s+([A-Za-z_][A-Za-z0-9_]*)/g;
const STATIC_RE =
  /\bstatic\s+(?!stock\b)(?!native\b)(?!public\b)(?!forward\b)(?!const\b)([A-Za-z_][A-Za-z0-9_]*)(?!\s*\()/g;
const DECL_CONT_RE = /\s*(?:=\s*[^;,]*)?,\s*([A-Za-z_][A-Za-z0-9_]*)/y;
const OCC_RE = /\b[A-Za-z_][A-Za-z0-9_]*/g;
const MEMBER_SEG_RE = /[,{]([^,{}]+)(?=[,}])/g;

export function stripCode(src: string): string {
  const n = src.length;
  let out = "";
  let i = 0;
  let seg = 0;
  while (i < n) {
    const c = src[i];
    const d = i + 1 < n ? src[i + 1] : "";
    if (c === "/" && d === "/") {
      out += src.slice(seg, i);
      let j = i;
      while (j < n && src[j] !== "\n") j++;
      out += " ".repeat(j - i);
      i = seg = j;
    } else if (c === "/" && d === "*") {
      out += src.slice(seg, i);
      let j = i + 2;
      while (j < n && !(src[j] === "*" && src[j + 1] === "/")) j++;
      j = j < n ? j + 2 : n;
      for (let k = i; k < j; k++) out += src[k] === "\n" ? "\n" : " ";
      i = seg = j;
    } else if (c === '"' || c === "'") {
      out += src.slice(seg, i);
      let j = i + 1;
      while (j < n && src[j] !== "\n") {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src[j] === c) {
          j++;
          break;
        }
        j++;
      }
      for (let k = i; k < j && k < n; k++) out += src[k] === "\n" ? "\n" : " ";
      i = seg = j;
    } else {
      i++;
    }
  }
  return out + src.slice(seg, n);
}

async function collectFiles(dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await collectFiles(join(dir, entry.name), out);
    } else if (entry.isFile() && FILE_RE.test(entry.name)) {
      out.push(join(dir, entry.name));
    }
  }
}

/** Absolute paths of every *.pwn/*.inc under root, sorted. */
export async function collectSourceFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  await collectFiles(root, out);
  out.sort();
  return out;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function spanEnd(cleaned: string, from: number): number {
  const open = cleaned.indexOf("{", from);
  const semi = cleaned.indexOf(";", from);
  if (semi !== -1 && (open === -1 || semi < open)) return semi;
  if (open === -1) return Math.max(0, cleaned.length - 1);
  let depth = 0;
  for (let i = open; i < cleaned.length; i++) {
    const c = cleaned[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return Math.max(0, cleaned.length - 1);
}

function paramName(seg: string): { name: string; off: number } | undefined {
  let i = 0;
  const lead = /^\s*/.exec(seg);
  if (lead) i = lead[0].length;
  for (;;) {
    const m = /^(?:const\s+|&\s*)/.exec(seg.slice(i));
    if (!m) break;
    i += m[0].length;
  }
  const tryName = (start: number): { name: string; off: number } | undefined => {
    const nm = /^[A-Za-z_][A-Za-z0-9_]*/.exec(seg.slice(start));
    if (!nm) return undefined;
    const tail = seg.slice(start + nm[0].length);
    if (!/^(?:\s*\[[^\]]*\])?\s*(?:=[\s\S]*)?$/.test(tail)) return undefined;
    return { name: nm[0], off: start };
  };
  const tag = /^(?:[A-Za-z_][A-Za-z0-9_]*:\s*)/.exec(seg.slice(i));
  if (tag) {
    const tagged = tryName(i + tag[0].length);
    if (tagged) return tagged;
  }
  return tryName(i);
}

function collectParams(cleaned: string, from: number): { name: string; off: number }[] {
  const out: { name: string; off: number }[] = [];
  let depth = 1;
  let i = from;
  while (i < cleaned.length) {
    const c = cleaned[i];
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) break;
    } else if (c === "{" || c === ";") return out;
    i++;
  }
  if (depth !== 0) return out;
  const close = i;
  let segStart = from;
  let nested = 0;
  for (let j = from; j <= close; j++) {
    const c = cleaned[j];
    if (c === "(") nested++;
    else if (c === ")") nested--;
    if ((c === "," && nested === 0) || j === close) {
      const p = paramName(cleaned.slice(segStart, j));
      if (p) out.push({ name: p.name, off: segStart + p.off });
      segStart = j + 1;
    }
  }
  return out;
}

function pushDecl(raws: RawDef[], cleaned: string, m: RegExpExecArray, name: string): void {
  const nameStart = m.index + m[0].length - name.length;
  raws.push({ pos: m.index, nameStart, name, kind: "variable" });
  let cursor = m.index + m[0].length;
  for (;;) {
    DECL_CONT_RE.lastIndex = cursor;
    const c = DECL_CONT_RE.exec(cleaned);
    if (!c) break;
    const contName = c[1];
    const contStart = c.index + c[0].length - contName.length;
    raws.push({ pos: contStart, nameStart: contStart, name: contName, kind: "variable" });
    cursor = DECL_CONT_RE.lastIndex;
  }
}

function pushDef(map: Map<string, IndexSymbol[]>, sym: IndexSymbol): void {
  const arr = map.get(sym.name);
  const last = arr === undefined ? undefined : arr[arr.length - 1];
  if (last && last.file === sym.file && last.line === sym.line && last.col === sym.col) return;
  if (arr) arr.push(sym);
  else map.set(sym.name, [sym]);
}

function extractMembers(
  cleaned: string,
  from: number,
  to: number,
  file: string,
  depth: number,
  inFunction: boolean,
  lineOf: (pos: number) => number,
  starts: number[]
): IndexSymbol[] {
  const out: IndexSymbol[] = [];
  const slice = cleaned.slice(from, to + 1);
  MEMBER_SEG_RE.lastIndex = 0;
  for (let m = MEMBER_SEG_RE.exec(slice); m; m = MEMBER_SEG_RE.exec(slice)) {
    const segStart = from + m.index + 1;
    const p = paramName(m[1]);
    if (!p) continue;
    const off = segStart + p.off;
    const line = lineOf(off);
    out.push({
      name: p.name,
      kind: "member",
      file,
      line,
      col: off - starts[line - 1],
      endLine: line,
      depth,
      inFunction,
    });
  }
  return out;
}

function indexFile(
  file: string,
  text: string,
  defs: Map<string, IndexSymbol[]>,
  occ: Map<string, Occurrence[]>,
  byFile: Map<string, IndexSymbol[]>
): void {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const cleaned = stripCode(text);
  const starts = lineStarts(cleaned);
  const lineOf = (pos: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  const raws: RawDef[] = [];

  FN_RE.lastIndex = 0;
  for (let m = FN_RE.exec(cleaned); m; m = FN_RE.exec(cleaned)) {
    const name = m[1];
    const bodyFrom = m.index + m[0].length - 1;
    const end = spanEnd(cleaned, bodyFrom);
    raws.push({
      pos: m.index,
      nameStart: m.index + m[0].lastIndexOf(name),
      name,
      kind: "function",
      spanEnd: end,
      declaration: cleaned[end] === ";",
    });
    for (const p of collectParams(cleaned, bodyFrom + 1)) {
      raws.push({ pos: p.off, nameStart: p.off, name: p.name, kind: "variable" });
    }
  }

  CMD_RE.lastIndex = 0;
  for (let m = CMD_RE.exec(cleaned); m; m = CMD_RE.exec(cleaned)) {
    const name = m[1];
    const bodyFrom = m.index + m[0].length - 1;
    const end = spanEnd(cleaned, bodyFrom);
    raws.push({
      pos: m.index,
      nameStart: m.index + m[0].lastIndexOf(name),
      name,
      kind: "function",
      spanEnd: end,
      declaration: cleaned[end] === ";",
    });
    for (const p of collectParams(cleaned, bodyFrom + 1)) {
      raws.push({ pos: p.off, nameStart: p.off, name: p.name, kind: "variable" });
    }
  }

  DEFINE_RE.lastIndex = 0;
  for (let m = DEFINE_RE.exec(cleaned); m; m = DEFINE_RE.exec(cleaned)) {
    const name = m[1];
    raws.push({
      pos: m.index,
      nameStart: m.index + m[0].length - name.length,
      name,
      kind: "define",
    });
  }

  ENUM_RE.lastIndex = 0;
  for (let m = ENUM_RE.exec(cleaned); m; m = ENUM_RE.exec(cleaned)) {
    const name = m[1];
    const nameStart = m.index + m[0].length - name.length;
    raws.push({
      pos: m.index,
      nameStart,
      name,
      kind: "enum",
      spanEnd: spanEnd(cleaned, nameStart),
    });
  }

  NEW_RE.lastIndex = 0;
  for (let m = NEW_RE.exec(cleaned); m; m = NEW_RE.exec(cleaned)) pushDecl(raws, cleaned, m, m[1]);
  CONST_RE.lastIndex = 0;
  for (let m = CONST_RE.exec(cleaned); m; m = CONST_RE.exec(cleaned)) pushDecl(raws, cleaned, m, m[1]);
  STATIC_RE.lastIndex = 0;
  for (let m = STATIC_RE.exec(cleaned); m; m = STATIC_RE.exec(cleaned)) pushDecl(raws, cleaned, m, m[1]);

  raws.sort((a, b) => a.pos - b.pos);

  let cursor = 0;
  let depth = 0;
  for (const r of raws) {
    while (cursor < r.pos) {
      const c = cleaned[cursor];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      cursor++;
    }
    r.depth = depth;
  }

  const spans = raws
    .filter((r) => r.kind === "function" && r.spanEnd !== undefined)
    .map((r) => ({ start: r.pos, end: r.spanEnd as number, name: r.name }));
  for (const r of raws) {
    r.inFunction = spans.some((s) => s.start <= r.pos && r.pos <= s.end);
  }

  const symbols: IndexSymbol[] = [];
  for (const r of raws) {
    const line = lineOf(r.nameStart);
    const col = r.nameStart - starts[line - 1];
    let endLine = line;
    if (r.kind === "function" || r.kind === "enum") {
      endLine = lineOf(r.spanEnd as number);
    } else if (r.kind === "variable") {
      const semi = cleaned.indexOf(";", r.nameStart);
      endLine = semi >= 0 ? lineOf(semi) : line;
    }
    const sym: IndexSymbol = {
      name: r.name,
      kind: r.kind,
      file,
      line,
      col,
      endLine,
      depth: r.depth as number,
      inFunction: r.inFunction as boolean,
    };
    if (r.declaration) sym.declaration = true;
    if (r.kind === "define") {
      const cleanedTail = cleaned.slice(r.nameStart + r.name.length);
      const rawTail = text.slice(r.nameStart + r.name.length);
      const lineEnd = (s: string): string => {
        const nl = s.indexOf("\n");
        return (nl === -1 ? s : s.slice(0, nl)).trim();
      };
      const value = lineEnd(cleanedTail) || lineEnd(rawTail);
      if (value) sym.value = value.slice(0, 160);
    }
    if (r.kind === "enum" && r.spanEnd !== undefined) {
      const members = extractMembers(
        cleaned,
        r.nameStart,
        r.spanEnd,
        file,
        (r.depth as number) + 1,
        r.inFunction as boolean,
        lineOf,
        starts
      );
      if (members.length > 0) sym.members = members;
      for (const member of members) pushDef(defs, member);
    }
    pushDef(defs, sym);
    symbols.push(sym);
  }
  byFile.set(file, symbols);

  OCC_RE.lastIndex = 0;
  for (let m = OCC_RE.exec(cleaned); m; m = OCC_RE.exec(cleaned)) {
    const name = m[0];
    const line = lineOf(m.index);
    const arr = occ.get(name);
    const last = arr === undefined ? undefined : arr[arr.length - 1];
    if (last && last.file === file && last.line === line) continue;
    let k = m.index + name.length;
    while (k < cleaned.length && /\s/.test(cleaned[k])) k++;
    const span = spans.find((s) => s.start <= m.index && m.index <= s.end);
    const entry: Occurrence = {
      file,
      line,
      col: m.index - starts[line - 1],
      isCall: cleaned[k] === "(",
      enclosing: span?.name,
    };
    if (arr) arr.push(entry);
    else occ.set(name, [entry]);
  }
}

export async function buildIndex(root: string): Promise<SourceIndex> {
  const files = await collectSourceFiles(root);
  const texts = await Promise.all(
    files.map((f) => readFile(f, "utf8").catch(() => undefined as string | undefined))
  );
  const definitions = new Map<string, IndexSymbol[]>();
  const occurrences = new Map<string, Occurrence[]>();
  const byFile = new Map<string, IndexSymbol[]>();
  for (let i = 0; i < files.length; i++) {
    const text = texts[i];
    if (text === undefined) continue;
    indexFile(files[i], text, definitions, occurrences, byFile);
  }
  return { definitions, occurrences, byFile, files: files.length };
}
