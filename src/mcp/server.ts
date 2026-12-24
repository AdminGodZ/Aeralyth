/**
 * Aeralyth MCP server: lets MCP clients (Claude Code, Claude Desktop, …) work
 * with an Aeralyth vault. It is a full vault client running on this machine:
 * it signs in, unlocks the vault in a worker thread and encrypts and decrypts
 * locally, so the server still only ever sees ciphertext.
 *
 * Configuration (environment):
 *   AERALYTH_URL               https://your-aeralyth.example
 *   AERALYTH_USERNAME          account name
 *   AERALYTH_PASSWORD_COMMAND  command that prints the password (preferred), or
 *   AERALYTH_PASSWORD          the password itself
 *
 * Optional:
 *   AERALYTH_PASSWORD_STORE_COMMAND
 *                              command that reads a new password on stdin and
 *                              saves it where the password command reads it;
 *                              change_password needs it to make one itself
 *   AERALYTH_PASSWORD_FOLDER   folder for the passwords of accounts made with
 *                              admin_create_user (default
 *                              ~/.aeralyth-mcp/passwords)
 *   AERALYTH_LOCAL_FOLDERS     the only folders uploads and downloads may use,
 *                              separated like PATH (default: any)
 *   AERALYTH_STORAGE_URL       the only storage address file data may go to
 *                              (default: the first one Aeralyth names)
 */
import { homedir } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { createApiFetch, normalizeOrigin } from "@/mcp/api-fetch";
import { createKeepAliveFetch } from "@/mcp/keep-alive";
import { LocalAccess, parseLocalFolders } from "@/mcp/local-access";
import { resolveLocalPath } from "@/mcp/local-files";
import { startNodeVaultWorker } from "@/mcp/node-worker-port";
import { PasswordStore, passwordSourceFrom } from "@/mcp/password-store";
import { AeralythSession, messageOf } from "@/mcp/session";
import { StdioMcpServer } from "@/mcp/stdio-server";
import { parseStorageOrigins, StorageGuard } from "@/mcp/storage-address";
import { removeLeftovers, temporaryFiles } from "@/mcp/temporary-files";
import { createTools, SERVER_INSTRUCTIONS } from "@/mcp/tools";

const VERSION = "0.1.0";
/** How long calls that were stopped may take to clean up after themselves. */
const SETTLE_MS = 2_000;

function log(message: string): void {
  process.stderr.write(`[aeralyth-mcp] ${message}\n`);
}

// stdout carries the protocol; anything the vault modules print goes to stderr.
console.log = console.error;
console.info = console.error;
console.debug = console.error;

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} in the MCP server's environment.`);
  return value;
}

async function main(): Promise<void> {
  // However the process ends, decrypted files do not stay behind.
  process.on("exit", () => temporaryFiles.removeAllNow());
  const origin = normalizeOrigin(requiredEnv("AERALYTH_URL"));
  const username = requiredEnv("AERALYTH_USERNAME");
  const ownFolder = path.join(homedir(), ".aeralyth-mcp");
  const passwordStore = new PasswordStore(
    passwordSourceFrom(process.env),
    ownFolder,
    `${origin}\n${username.toLowerCase()}`,
  );
  const newPasswordsFolder = resolveLocalPath(
    process.env.AERALYTH_PASSWORD_FOLDER?.trim() ||
      path.join(ownFolder, "passwords"),
  );
  const localAccess = new LocalAccess({
    folders: parseLocalFolders(process.env.AERALYTH_LOCAL_FOLDERS),
    privateFolders: [ownFolder, newPasswordsFolder],
  });
  const storage = new StorageGuard({
    apiOrigin: origin,
    allowedOrigins: parseStorageOrigins(process.env.AERALYTH_STORAGE_URL),
    log,
  });
  const workerUrl = new URL("./aeralyth-vault-worker.mjs", import.meta.url);
  const patternWorkerUrl = new URL(
    "./aeralyth-pattern-worker.mjs",
    import.meta.url,
  );

  // Loads Node's fetch while the password command runs, so that sign-in
  // already uses the connections the first tool call will want.
  void fetch("data:,").catch(() => undefined);
  let session: AeralythSession | null = null;
  const send = createKeepAliveFetch({
    createAgent: () => storage.createAgent(),
  });
  const api = createApiFetch({
    origin,
    userAgent: `aeralyth-mcp/${VERSION}`,
    fetch: send,
    storageFetch: storage.fetchThrough(send),
    onApiResponse: (status, path) => session?.noteApiResponse(status, path),
    onApiChange: () => session?.noteApiChange(),
  });
  globalThis.fetch = api.fetch;

  session = new AeralythSession({
    origin,
    username,
    password: () => passwordStore.read(),
    passwordStore,
    startWorker: () => startNodeVaultWorker(workerUrl),
    log,
  });
  const activeSession = session;

  const server = new StdioMcpServer({
    name: "aeralyth",
    title: "Aeralyth",
    version: VERSION,
    instructions: SERVER_INSTRUCTIONS,
    tools: createTools(activeSession, {
      passwordStore,
      newPasswordsFolder,
      localAccess,
      startPatternWorker: (search) =>
        new Worker(patternWorkerUrl, {
          name: "aeralyth-pattern",
          workerData: search,
        }),
    }),
    write: (line) => process.stdout.write(line),
    log,
  });

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => server.receive(chunk));
  let stopping = false;
  const shutdown = () => {
    // Clients close the pipe and send signals shortly after one another.
    if (stopping) return;
    stopping = true;
    server.abortAll("The MCP client disconnected.");
    // First, because a client that is in a hurry kills the process soon.
    temporaryFiles.removeAllNow();
    const settled = new Promise<void>((resolve) => {
      setTimeout(resolve, SETTLE_MS);
      void server.settled().then(resolve);
    });
    void settled
      .then(() => activeSession.close())
      .finally(() => process.exit(0));
  };
  process.stdin.on("end", shutdown);
  process.stdout.on("error", shutdown);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, shutdown);
  }
  // This process has created nothing yet, so what it finds is not its own.
  removeLeftovers().catch((failure: unknown) => {
    log(`Older temporary files were not removed: ${messageOf(failure)}`);
  });

  // Sign in and unlock ahead of the first tool call; Argon2id takes a moment.
  activeSession.connect().catch((failure: unknown) => {
    log(`Sign-in will be retried on the next tool call: ${messageOf(failure)}`);
  });
}

main().catch((failure: unknown) => {
  log(messageOf(failure));
  process.exit(1);
});
