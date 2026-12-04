import * as path from "path";
import { workspace, ExtensionContext } from "vscode";
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
} from "vscode-languageclient/node";

let client: LanguageClient | undefined;

export function activate(context: ExtensionContext): void {
  const serverModule = context.asAbsolutePath(path.join("out", "server", "server.js"));
  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: { module: serverModule, transport: TransportKind.ipc, options: { execArgv: ["--nolazy", "--inspect=6009"] } },
  };

  const cfg = workspace.getConfiguration("pawncc");
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: "file", language: "pawn" }],
    synchronize: {
      fileEvents: workspace.createFileSystemWatcher("**/*.{pwn,inc}"),
      configurationSection: "pawncc",
    },
    initializationOptions: {
      pawncc: {
        executable: cfg.get<string>("executable"),
        mainScript: cfg.get<string>("mainScript"),
        includePaths: cfg.get<string[]>("includePaths"),
        flags: cfg.get<string[]>("flags"),
        debounceMs: cfg.get<number>("debounceMs"),
        symbols: cfg.get<boolean>("symbols"),
        env: cfg.get<Record<string, string>>("env"),
      },
    },
  };

  client = new LanguageClient("pawncc", "pawncc-lsp", serverOptions, clientOptions);
  client.start();
}

export function deactivate(): Thenable<void> | undefined {
  return client?.stop();
}
