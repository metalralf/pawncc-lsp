# pawncc-lsp

![pawncc-lsp — compiler-accurate Pawn language server](images/banner.png)

[![CI](https://github.com/metalralf/pawncc-lsp/actions/workflows/ci.yml/badge.svg)](https://github.com/metalralf/pawncc-lsp/actions/workflows/ci.yml)

**IntelliSense for SA-MP / open.mp Pawn that runs the real compiler instead of
 guessing.** The extension feeds your code to `pawncc` — the same compiler
 your server build uses — and turns its output into editor features:
 diagnostics on save that match your build exactly, completion, hover and
 doc comments from the compiler's own `-r` symbol dump, and navigation
 (goto-def, references, outline, call hierarchy) from a comment/string-aware
 line index that never has to reverse-engineer what your macros expand to.

Unlike every existing Pawn extension (which regex-scan open files or ship their
own young parsers), nothing here re-implements the language — the compiler is
the single source of truth:

| Feature | Data source |
|---|---|
| **Diagnostics on open/save/external file changes** (errors + warnings, in includes too) | live `pawncc` runs (~1.7 s for a 111-file gamemode) — same parser your build uses |
| **Completion** (2,100+ functions, constants, enums) | the compiler's `-r` pawndoc cross-reference dump |
| **Hover** (exact signatures, param names/types, referrers) | same dump |
| **goto-def / find-references / file outline** | the line indexer: comment/string-aware spans over every workspace `.pwn`/`.inc` |
| **Signature help** while typing `f(` | the `-r` dump, with active-parameter tracking |
| **Quick fixes** | anchored on pawncc diagnostics: did-you-mean swap, unused-variable removal, missing `forward` |
| **Clickable `#include` links, defined-in hovers, Go to Implementation** | source-aware include resolution + line index (forward → body) |
| **Workspace symbols (Ctrl+T) + reference-count CodeLens** | line-index definitions and occurrence counts |
| **pawndoc doc comments (JSDoc-style)** | `///` / `/** */` XML-tagged docs flow from the `-r` dump into hover + completion |
| **Incoming call hierarchy / color decorations** | occurrence index; `0xRRGGBBAA` + `{RRGGBB}` literals |
| **Snippets** | curated SA-MP/open.mp set (`snippets/pawn.json`) |
| **Syntax highlighting** | bundled TextMate grammar (`syntaxes/Pawn.tmLanguage`) |

## Why

Every high-install Pawn extension is highlight-only, and even the official
`openmp.pawn-development` extension has **no server-side diagnostics** (errors
only via a build task) and computes symbols with line-regexes that diverge from
what actually compiles — fatal in macro-heavy code (YSI, ALS hooks, project
macros). This server compiles your code instead of guessing. Nothing on the
market wires `pawncc` itself into an LSP.

## Status (1.0.0, unpublished)

- ✅ Tier 1 — diagnostics: broken fixtures get red squiggles from real
  `pawncc` output (`file(line) : error NNN: …`), attributed per file,
  on open/save and on external file changes — typing alone never
  recompiles (compiler and index read disk; save is the source of truth).
- ✅ Tier 2a — completion + hover from the `-r` symbol dump (2,102 functions
  on the reference gamemode, with signatures, params, referrers).
- ✅ Tier 2b — goto-definition, find-references (occurrence-based; comments
  and strings excluded), documentSymbol outline.
- ✅ Editor extras ported from competitor extensions (design study, our own
  code): signature help, quick fixes, incoming call hierarchy, document
  colors, doc-comment continuation on Enter, 24 snippets, `.p`/`.pawn` claims,
  clickable `#include` links, defined-in hovers, Go-to-Implementation,
  pawndoc doc comments in hover and completion.
- ✅ Packaging — `vsce package` → `pawncc-lsp-1.0.0.vsix`; CI builds and
  uploads the same artifact on every push. Marketplace publishing is **not
  planned** (deliberate choice — see the language-id note below).
- ✅ Git remote — `github.com/metalralf/pawncc-lsp`, master pushed.

## Install (not published to the Marketplace)

```sh
npm install
npm run compile
npx @vscode/vsce package
code --install-extension pawncc-lsp-*.vsix
```

Use `codium` instead of `code` on VSCodium. Then open a Pawn project:
projects that vendor a compiler (`tools/pawnc/`, `pawnc/bin/`,
`pawnc/pawncc`) work with **zero settings**; otherwise set
`pawncc.executable` — if no compiler is found at all, a toast offers the
download link. Press F5 from a checkout to run the Extension Development
Host (see Develop).

## Develop

```sh
npm install
npm run compile     # tsc → out/
npm run smoke       # raw-LSP end-to-end test (27 assertions)
```

The smoke test needs a `pawncc`; it uses, in order: `$PAWNCC_BIN`
(+ `$PAWNCC_LIBDIR` as `LD_LIBRARY_PATH`), the vendored toolchain of the
True Life RPG repo (sibling folder), or `pawncc` on `PATH`.

CI (`.github/workflows/ci.yml`) runs the same gate on every push: compile,
smoke against the pinned open.mp 3.10.11 compiler release (sha256-verified),
then `vsce package` with the VSIX uploaded as an artifact.

Run the extension: open this folder in VS Code and press F5 (Extension
Development Host) — the server runs from `out/server/server.js`. Then open
`scripts/fixtures/demo/main.pwn`: it is built to show every feature at once
(one deliberate error in red, warning 235 in amber, completion/hover/goto-def
on `Add`) — point `pawncc.executable` at a compiler first, or vendor one at
`tools/pawnc/` and detection takes over.

## Configuration

| Setting | Default | Purpose |
|---|---|---|
| `pawncc.executable` | `pawncc` | compiler binary; at the default it auto-detects vendored `tools/pawnc/`, `pawnc/bin/`, `pawnc/pawncc` in the workspace, then falls back to PATH (a missing compiler gets a toast with the download link) |
| `pawncc.mainScript` | auto: shallowest `*.pwn` in the workspace (walks subfolders, e.g. `gamemode/Main.pwn`) | what gets compiled (the whole include tree is analyzed) |
| `pawncc.includePaths` | auto: `openmp-include/`, `includes/`, `qawno/include/` | `-i` paths |
| `pawncc.flags` | `[]` | extra flags (e.g. `["-;+"]` to match your build; **never** `-E`) |
| `pawncc.env` | `{}` | compiler process env; auto-filled with the toolchain directory when a detected compiler ships `libpawnc` beside it |
| `pawncc.symbols` | `true` | generate the `-r` dump for completion/hover (~0 s extra) |

> **Zero-config:** quoted `#include "file.inc"` resolves relative to its
> source file automatically; angle `#include <file>` uses `pawncc.includePaths`.
>
> **Note:** this extension and `openmp.pawn-development` both claim the `pawn`
> language id — disable one of them to avoid duplicate language services.

## Architecture

Data flow, compiler output formats and parser quirks are documented in the
module headers under `src/server/` (start with `server.ts`).

## License

Code in this repository is licensed under
**[CC BY-NC-ND 4.0](https://creativecommons.org/licenses/by-nc-nd/4.0/)**:
free to use for personal and non-commercial purposes with attribution, but
**no monetization and no distribution of modified versions** — you may not
sell it, repackage it, offer it as a paid service, or include it in a
commercial product (private patches for your own use are yours to keep).
Copyright stays solely with the author, and — as Section 6(c) of the
license itself allows — **future versions of this project may be released
under different terms**; this is not a one-way door.

Third-party exception: the bundled syntax-highlighting grammar
(`syntaxes/Pawn.tmLanguage`) comes from
[openmultiplayer/vscode-pawn](https://github.com/openmultiplayer/vscode-pawn)
(MIT, Indian Ocean Roleplay 2019), itself derived from Eldar Abusalimov's
SublimeCImproved / the original TextMate C grammar. It remains under its own
MIT terms, and the full attribution travels inside the file.
