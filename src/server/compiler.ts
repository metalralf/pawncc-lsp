/**
 * pawncc runner and output parser.
 *
 * Compiler diagnostics format (open.mp fork 3.10.11, verified):
 *   /abs/or/rel/file.pwn(123) : error 017: undefined symbol "foo"
 *   /abs/or/rel/file.pwn(45) : warning 204: symbol is assigned a value ...
 *   file.inc(9) : user warning: Semicolons were disabled ... (user warnings
 *                 have no number)
 * Lines are 1-based. Paths are relative to the compile cwd unless absolute.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, isAbsolute, dirname } from "node:path";

export interface PawnccIssue {
  /** Absolute file path (resolved against cwd). */
  file: string;
  /** 1-based line. */
  line: number;
  severity: "error" | "warning";
  /** Numeric code like "017", or undefined for user warnings. */
  code?: string;
  message: string;
}

export interface PawnccRunOptions {
  executable: string;
  cwd: string;
  mainScript: string;
  includePaths: string[];
  flags: string[];
  /** Ask for the -r pawndoc XML dump; its temp path is returned. */
  withSymbols: boolean;
  /** Extra environment for the compiler process (e.g. LD_LIBRARY_PATH). */
  env?: Record<string, string>;
}

export interface PawnccRunResult {
  issues: PawnccIssue[];
  /** Temp file with the -r pawndoc XML, or undefined. Caller must delete. */
  symbolsPath?: string;
  elapsedMs: number;
  /** Raw compiler output (stdout+stderr), for logging/debugging. */
  raw: string;
}

const ISSUE_RE = /^(.*?)\((\d+)\)\s*:\s*(error|fatal error|warning|user warning)\s*(\d+)?:?\s*(.*)$/;

export function parsePawnccOutput(raw: string, cwd: string): PawnccIssue[] {
  const issues: PawnccIssue[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = ISSUE_RE.exec(line.trimEnd());
    if (!m) continue;
    const [, file, lineNo, kind, code, message] = m;
    if (!file || !lineNo || !kind || !message) continue;
    // Ignore non-locatable meta lines (e.g. "Compilation aborted" style output).
    const sev = kind === "error" || kind === "fatal error" ? "error" : "warning";
    issues.push({
      file: isAbsolute(file) ? file : resolve(cwd, file),
      line: Number(lineNo),
      severity: sev,
      code: code || undefined,
      message: message.trim(),
    });
  }
  return issues;
}

export async function runPawncc(opts: PawnccRunOptions): Promise<PawnccRunResult> {
  const started = Date.now();
  const args: string[] = [];
  for (const inc of opts.includePaths) {
    args.push(`-i${inc}`);
  }
  let symbolsPath: string | undefined;
  if (opts.withSymbols) {
    const dir = await mkdtemp(join(tmpdir(), "pawncc-lsp-"));
    symbolsPath = join(dir, "symbols.xml");
    args.push(`-r${symbolsPath}`);
  }
  args.push(...opts.flags, opts.mainScript);

  const raw = await new Promise<string>((resolvePromise, reject) => {
    const child = spawn(opts.executable, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", () => resolvePromise(out));
  }).catch(async (err: unknown) => {
    if (symbolsPath) {
      await rm(dirname(symbolsPath), { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  });

  let symbols: string | undefined;
  if (symbolsPath) {
    try {
      // Only hand the XML over if the compiler actually produced it.
      await readFile(symbolsPath, "utf8");
      symbols = symbolsPath;
    } catch {
      await rm(dirname(symbolsPath), { recursive: true, force: true }).catch(() => {});
      symbols = undefined;
    }
  }

  return {
    issues: parsePawnccOutput(raw, opts.cwd),
    symbolsPath: symbols,
    elapsedMs: Date.now() - started,
    raw,
  };
}

/**
 * Remove pawncc-lsp temp dirs left behind when a compile was interrupted
 * (extension host killed mid-run by a reload/reinstall).
 */
export async function sweepStaleSymbolDirs(maxAgeMs = 3600_000): Promise<void> {
  try {
    const entries = await readdir(tmpdir());
    const cutoff = Date.now() - maxAgeMs;
    for (const name of entries) {
      if (!name.startsWith("pawncc-lsp-")) continue;
      try {
        const st = await stat(join(tmpdir(), name));
        if (st.isDirectory() && st.mtimeMs < cutoff) {
          await rm(join(tmpdir(), name), { recursive: true, force: true });
        }
      } catch {
        /* raced with another process */
      }
    }
  } catch {
    /* tmpdir unreadable — nothing to do */
  }
}
