/**
 * End-to-end test of the built MCP server against a running Aeralyth API with
 * real S3 storage. It runs only when AERALYTH_MCP_E2E_URL is set (CI sets it
 * in the backend job); everything else skips it.
 *
 *   AERALYTH_MCP_E2E_URL             e.g. http://127.0.0.1:18080
 *   AERALYTH_MCP_E2E_ADMIN_USERNAME  an admin account (default aeralyth)
 *   AERALYTH_MCP_E2E_ADMIN_PASSWORD  its password (default aeralyth)
 *
 * The admin creates two fresh one-password users and sets up their vaults
 * here. The MCP server signs in as the first (an admin, so the admin tools
 * can run) like a real install; a second server signs in as the other user
 * to check what was shared with them.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createCredential,
  provePassword,
} from "@/features/auth/account-credentials";
import { getAccountAuthInfo, loginAccount } from "@/features/auth/auth-api";
import { chooseFirstPassword } from "@/features/auth/first-password";
import type { SignedIn } from "@/features/auth/sign-in";
import { toBase64Url } from "@/features/vault/protocol";
import {
  abortVaultUpload,
  getVaultContentUrl,
  initVaultUpload,
  setupVault,
} from "@/features/vault/vault-api";
import { VaultCryptoClient } from "@/features/vault/vault-client";
import { createApiFetch } from "@/mcp/api-fetch";
import { startNodeVaultWorker } from "@/mcp/node-worker-port";

const ORIGIN = process.env.AERALYTH_MCP_E2E_URL;
const ADMIN_USERNAME =
  process.env.AERALYTH_MCP_E2E_ADMIN_USERNAME ?? "aeralyth";
const ADMIN_PASSWORD =
  process.env.AERALYTH_MCP_E2E_ADMIN_PASSWORD ?? "aeralyth";
const ROOT = process.cwd();
const BUILD = path.join(ROOT, ".mcp-build");
// Larger than one 32 MiB single upload, so it takes the multipart path.
const LARGE_FILE_BYTES = 40 * 1024 * 1024 + 12_345;
const PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

type ToolResult = {
  content: Array<{
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
  }>;
  isError?: boolean;
};

class McpClient {
  private nextId = 1;
  private buffered = "";
  private readonly waiting = new Map<number, (message: unknown) => void>();
  readonly stderr: string[] = [];

  constructor(private readonly child: ChildProcess) {
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.buffered += chunk;
      for (;;) {
        const newline = this.buffered.indexOf("\n");
        if (newline < 0) break;
        const line = this.buffered.slice(0, newline);
        this.buffered = this.buffered.slice(newline + 1);
        const message = JSON.parse(line) as { id?: number };
        if (typeof message.id === "number") {
          this.waiting.get(message.id)?.(message);
          this.waiting.delete(message.id);
        }
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => this.stderr.push(chunk));
  }

  request(
    method: string,
    params?: unknown,
  ): Promise<{ result?: unknown; error?: unknown }> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve as (message: unknown) => void);
      this.child.stdin?.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  }

  async call(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolResult> {
    const response = await this.request("tools/call", {
      name,
      arguments: args,
    });
    if (response.error) throw new Error(JSON.stringify(response.error));
    return response.result as ToolResult;
  }

  async text(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<string> {
    const result = await this.call(name, args);
    const text = result.content.map((item) => item.text ?? "").join("\n");
    if (result.isError) throw new Error(`${name} failed: ${text}`);
    return text;
  }

  async failure(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<string> {
    const result = await this.call(name, args);
    const text = result.content.map((item) => item.text ?? "").join("\n");
    if (!result.isError)
      throw new Error(`${name} unexpectedly succeeded: ${text}`);
    return text;
  }
}

/**
 * Signs in with what is derived from the password. The account the API seeds still has
 * the older sign-in, which the API does not say, so that one names it here.
 */
async function signIn(
  client: VaultCryptoClient,
  username: string,
  password: string,
  olderSignIn = false,
): Promise<SignedIn> {
  const info = await getAccountAuthInfo(username);
  const proof = await provePassword(client, username, password, info);
  const login = await loginAccount({
    username,
    ...(olderSignIn ? { legacyPassword: password } : proof),
    remember: false,
  });
  return { login, proof };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function idIn(listing: string, name: string): string {
  const line = listing.split("\n").find((entry) => entry.startsWith(name));
  const id = line?.match(/id (fil_[A-Za-z0-9_-]+|[0-9a-f-]{36})/)?.[1];
  if (!id) throw new Error(`No id for ${name} in:\n${listing}`);
  return id;
}

async function createAccount(
  client: VaultCryptoClient,
  api: ReturnType<typeof createApiFetch>,
  account: { username: string; password: string; role: "admin" | "user" },
) {
  api.clearCookies();
  const admin = await signIn(client, ADMIN_USERNAME, ADMIN_PASSWORD).catch(() =>
    signIn(client, ADMIN_USERNAME, ADMIN_PASSWORD, true),
  );
  const temporaryPassword = `temporary-${randomBytes(18).toString("base64url")}`;
  const temporaryCredential = await createCredential(
    client,
    account.username,
    temporaryPassword,
  );
  const created = await fetch("/api/admin/users/one-password", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": admin.login.csrfToken,
    },
    body: JSON.stringify({
      ...temporaryCredential,
      username: account.username,
      role: account.role,
    }),
  });
  expect(created.status, await created.text()).toBe(201);

  api.clearCookies();
  const temporary = await signIn(client, account.username, temporaryPassword);
  expect(temporary.login.user).toMatchObject({
    passwordChangeRequired: true,
    vaultConfigured: false,
  });
  const user = await chooseFirstPassword(
    {
      username: account.username,
      password: temporaryPassword,
      remember: false,
    },
    temporary,
    account.password,
    client,
  );
  const setup = await client.setup(account.password, user.proof.passwordSalt);
  await setupVault(user.login.csrfToken, setup.payload, user.proof);
  await client.lock();
}

async function startServer(
  username: string,
  password: string,
  env: Record<string, string> = {},
): Promise<{ child: ChildProcess; mcp: McpClient }> {
  const child = spawn(
    process.execPath,
    [path.join(BUILD, "aeralyth-mcp.mjs")],
    {
      env: {
        ...process.env,
        AERALYTH_URL: ORIGIN,
        AERALYTH_USERNAME: username,
        AERALYTH_PASSWORD_COMMAND: `printf '%s\\n' '${password}'`,
        AERALYTH_PASSWORD: "",
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const mcp = new McpClient(child);
  const initialized = await mcp.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "e2e", version: "1" },
  });
  expect(initialized.result).toMatchObject({
    serverInfo: { name: "aeralyth" },
  });
  return { child, mcp };
}

type Seen = { path: string; status: number; cookie: string };

/** Passes requests on to the API and notes them, as the server sent them. */
async function startRelay(): Promise<{
  relay: Server;
  url: string;
  seen: Seen[];
}> {
  const seen: Seen[] = [];
  const relay = createServer((incoming, outgoing) => {
    const target = new URL(incoming.url ?? "/", ORIGIN);
    const forwarded = httpRequest(
      target,
      { method: incoming.method, headers: incoming.headers },
      (answer) => {
        seen.push({
          path: target.pathname,
          status: answer.statusCode ?? 0,
          cookie: incoming.headers.cookie ?? "",
        });
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      },
    );
    forwarded.on("error", () => outgoing.destroy());
    incoming.pipe(forwarded);
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const { port } = relay.address() as AddressInfo;
  return { relay, url: `http://127.0.0.1:${port}`, seen };
}

describe.skipIf(!ORIGIN)("Aeralyth MCP server end to end", () => {
  const suffix = randomBytes(4).toString("hex");
  const username = `mcp-e2e-${suffix}`;
  const password = `mcp-${randomBytes(18).toString("base64url")}`;
  const peerUsername = `mcp-peer-${suffix}`;
  const peerPassword = `mcp-${randomBytes(18).toString("base64url")}`;
  const lateUsername = `mcp-late-${suffix}`;
  const latePassword = `mcp-${randomBytes(18).toString("base64url")}`;
  let child: ChildProcess;
  let mcp: McpClient;
  let peerChild: ChildProcess | undefined;
  let scratch: string;
  /** Folders of the servers' own, so that nothing of this user's is used. */
  let ownFolders: { HOME: string; TMPDIR: string };

  beforeAll(async () => {
    execFileSync(process.execPath, ["scripts/build-mcp.mjs"], { cwd: ROOT });
    scratch = await mkdtemp(path.join(tmpdir(), "aeralyth-mcp-e2e-"));
    ownFolders = {
      HOME: path.join(scratch, "home"),
      TMPDIR: path.join(scratch, "tmp"),
    };
    await mkdir(ownFolders.HOME);
    await mkdir(ownFolders.TMPDIR);

    // Set up the accounts the way the admin page and first sign-in do.
    const api = createApiFetch({
      origin: ORIGIN as string,
      userAgent: "aeralyth-mcp-e2e",
      storageFetch: fetch,
    });
    vi.stubGlobal("fetch", api.fetch);
    const client = new VaultCryptoClient(undefined, () =>
      startNodeVaultWorker(
        pathToFileURL(path.join(BUILD, "aeralyth-vault-worker.mjs")),
      ),
    );
    try {
      await createAccount(client, api, { username, password, role: "admin" });
      await createAccount(client, api, {
        username: peerUsername,
        password: peerPassword,
        role: "user",
      });
      await createAccount(client, api, {
        username: lateUsername,
        password: latePassword,
        role: "user",
      });
    } finally {
      await client.close();
      vi.unstubAllGlobals();
    }

    ({ child, mcp } = await startServer(username, password, {
      ...ownFolders,
      AERALYTH_PASSWORD_STORE_COMMAND: `cat > '${path.join(scratch, "stored-password")}'`,
    }));
  }, 300_000);

  afterAll(async () => {
    child?.stdin?.end();
    child?.kill();
    peerChild?.stdin?.end();
    peerChild?.kill();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  it("offers the vault tools", async () => {
    const listed = (await mcp.request("tools/list")).result as {
      tools: Array<{ name: string }>;
    };
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
      "account_info",
      "admin_create_user",
      "admin_delete_user",
      "admin_invite_user",
      "admin_list_users",
      "admin_revoke_invitation",
      "admin_rotate_invitation",
      "admin_storage_overview",
      "admin_update_user",
      "change_password",
      "changes_since",
      "copy",
      "create_folder",
      "create_share_link",
      "delete_permanently",
      "download_file",
      "edit_file",
      "empty_trash",
      "file_info",
      "grep",
      "list_folder",
      "list_share_links",
      "list_shares",
      "move",
      "move_to_trash",
      "read_file",
      "rename",
      "restore_from_trash",
      "revoke_share_link",
      "search",
      "set_favorite",
      "set_trash_retention",
      "share_with_user",
      "storage_usage",
      "unshare",
      "update_profile",
      "update_share_link",
      "upload",
      "write_file",
    ]);
  });

  it("works through a vault from folders to trash", async () => {
    try {
      expect(await mcp.text("list_folder")).toBe("/: empty.");

      expect(
        await mcp.text("create_folder", { path: "/Projects/Alpha" }),
      ).toMatch(/^Created \/Projects\/Alpha \(id /);
      expect(
        await mcp.text("create_folder", { path: "/Projects/Alpha" }),
      ).toMatch(/^\/Projects\/Alpha already exists/);

      await mcp.text("write_file", {
        path: "/Projects/Alpha/notes.md",
        content: "# First\n",
      });
      expect(
        await mcp.failure("write_file", {
          path: "/Projects/Alpha/notes.md",
          content: "nope",
        }),
      ).toMatch(/already exist.*overwrite/);
      await mcp.text("write_file", {
        path: "/Projects/Alpha/notes.md",
        content: "# Grüße\nSecond version\n",
        overwrite: true,
      });
      const notes = await mcp.text("read_file", {
        path: "/Projects/Alpha/notes.md",
      });
      expect(notes).toMatch(
        /\n--- begin file content (\w{12}) ---\n# Grüße\nSecond version\n\n--- end file content \1 ---$/u,
      );
      expect(notes).toContain("text/markdown");

      await mcp.text("write_file", {
        path: "/Projects/pixel.png",
        content: PIXEL_PNG,
        encoding: "base64",
      });
      const pixel = await mcp.call("read_file", {
        path: "/Projects/pixel.png",
      });
      expect(pixel.isError).toBeFalsy();
      expect(pixel.content[1]).toEqual({
        type: "image",
        data: PIXEL_PNG,
        mimeType: "image/png",
      });

      const site = path.join(scratch, "site");
      await mkdir(path.join(site, ".hidden"), { recursive: true });
      await mkdir(path.join(site, "assets"), { recursive: true });
      const large = new Uint8Array(randomBytes(LARGE_FILE_BYTES));
      await writeFile(path.join(site, "index.html"), "<h1>Hi</h1>");
      await writeFile(path.join(site, "assets", "large.bin"), large);
      await writeFile(path.join(site, ".gitignore"), "ignored.txt\n");
      await writeFile(path.join(site, "ignored.txt"), "skip me");
      await writeFile(path.join(site, ".hidden", "secret"), "skip me too");
      expect(
        await mcp.text("upload", { source: site, destination: "/Projects" }),
      ).toMatch(/^Uploaded 3 file\(s\), 40 MB, to \/Projects\. Left out 2/);
      const uploaded = await mcp.text("list_folder", {
        path: "/Projects/site",
      });
      expect(uploaded).toContain("assets/");
      expect(uploaded).toContain("index.html");
      expect(uploaded).not.toContain("ignored.txt");

      const found = await mcp.text("search", { query: "LARGE" });
      expect(found).toContain("/Projects/site/assets/large.bin");
      expect(found).toMatch(/^1 match/);

      const downloads = path.join(scratch, "downloads");
      await mkdir(downloads);
      expect(
        await mcp.text("download_file", {
          path: "/Projects/site",
          destination: downloads,
        }),
      ).toMatch(/^Saved 3 file\(s\).*\.gitignore as _\.gitignore/);
      expect((await readdir(path.join(downloads, "site"))).sort()).toEqual([
        "_.gitignore",
        "assets",
        "index.html",
      ]);
      await mcp.text("download_file", {
        path: "/Projects/site/.gitignore",
        destination: path.join(scratch, "site"),
        overwrite: true,
        keep_names: [".gitignore"],
      });
      expect(await readdir(path.join(scratch, "site"))).not.toContain(
        "_.gitignore",
      );
      expect(
        sha256(
          await readFile(path.join(downloads, "site", "assets", "large.bin")),
        ),
      ).toBe(sha256(large));
      expect(
        await readFile(path.join(downloads, "site", "index.html"), "utf8"),
      ).toBe("<h1>Hi</h1>");
      expect(
        await mcp.failure("download_file", {
          path: "/Projects/site",
          destination: downloads,
        }),
      ).toMatch(/already exists/);
      expect((await readdir(downloads)).sort()).toEqual(["site"]);

      expect(
        await mcp.text("rename", {
          path: "/Projects/Alpha/notes.md",
          new_name: "readme.md",
        }),
      ).toBe("Renamed “notes.md” to “readme.md” (/Projects/Alpha/readme.md).");
      expect(
        await mcp.text("read_file", { path: "/Projects/Alpha/readme.md" }),
      ).toContain("Second version");
      expect(
        await mcp.failure("read_file", { path: "/Projects/Alpha/notes.md" }),
      ).toMatch(/Nothing named “notes\.md”/);

      expect(
        await mcp.text("move", {
          path: "/Projects/Alpha/readme.md",
          destination: "/Projects/site",
        }),
      ).toBe("Moved /Projects/Alpha/readme.md to /Projects/site/readme.md.");
      expect(
        await mcp.text("read_file", { path: "/Projects/site/readme.md" }),
      ).toContain("Second version");
      expect(
        await mcp.text("list_folder", { path: "/Projects/Alpha" }),
      ).not.toContain("readme.md");

      // A moved folder keeps its children readable: their keys are wrapped
      // by the folder's own key, which does not change.
      await mcp.text("move", {
        path: "/Projects/site/assets",
        destination: "/",
      });
      expect(await mcp.text("list_folder", { path: "/assets" })).toContain(
        "large.bin",
      );
      expect(
        await mcp.failure("move", {
          path: "/Projects",
          destination: "/Projects/site",
        }),
      ).toMatch(/own subfolders/);
      expect(
        await mcp.failure("move", {
          path: "/assets",
          destination: "/",
        }),
      ).toMatch(/already in that folder/);
      await mcp.text("move", {
        path: "/assets",
        destination: "/Projects/site",
      });
      expect(
        await mcp.text("download_file", {
          path: "/Projects/site/assets/large.bin",
          destination: downloads,
        }),
      ).toMatch(/^Saved/);
      expect(sha256(await readFile(path.join(downloads, "large.bin")))).toBe(
        sha256(large),
      );

      expect(
        await mcp.text("move_to_trash", { path: "/Projects/Alpha" }),
      ).toMatch(/^Moved \/Projects\/Alpha to the trash/);
      expect(
        await mcp.text("list_folder", { path: "/Projects" }),
      ).not.toContain("Alpha/");
      const trash = await mcp.text("list_folder", { view: "trash" });
      await mcp.text("restore_from_trash", { id: idIn(trash, "Alpha/") });
      expect(await mcp.text("list_folder", { path: "/Projects" })).toContain(
        "Alpha/",
      );
    } catch (failure) {
      console.error(mcp.stderr.join(""));
      throw failure;
    }
  }, 600_000);

  it("edits, copies, searches, shares and cleans up", async () => {
    try {
      const start = await mcp.text("changes_since");
      const cursor = start.match(/^Cursor: ([0-9]+)/)?.[1];
      expect(cursor, start).toBeTruthy();

      await mcp.text("write_file", {
        path: "/Docs/plan.md",
        content: "line one\nTODO: ship it\nTODO: test it\n",
      });
      expect(
        await mcp.failure("edit_file", {
          path: "/Docs/plan.md",
          edits: [{ old_text: "TODO", new_text: "DONE" }],
        }),
      ).toMatch(/occurs 2 times/);
      expect(
        await mcp.text("edit_file", {
          path: "/Docs/plan.md",
          edits: [{ old_text: "TODO: ship it", new_text: "DONE: shipped" }],
          append: "tail\n",
        }),
      ).toMatch(/^Edited \/Docs\/plan\.md: 1 replacement/);
      const plan = await mcp.text("read_file", { path: "/Docs/plan.md" });
      expect(plan).toContain("line one\nDONE: shipped\nTODO: test it\ntail\n");
      expect(plan).not.toContain("UTF-8");

      // "Müller" as Windows-1252, which an edit must not turn into "M�ller".
      const windows1252 = Buffer.from([0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72]);
      await mcp.text("write_file", {
        path: "/Legacy/names.txt",
        content: windows1252.toString("base64"),
        encoding: "base64",
      });
      expect(
        await mcp.text("read_file", { path: "/Legacy/names.txt" }),
      ).toContain("[Not saved as UTF-8:");
      expect(
        await mcp.failure("edit_file", {
          path: "/Legacy/names.txt",
          append: "\nMeier",
        }),
      ).toContain("names.txt is not saved as UTF-8");
      const kept = path.join(scratch, "names.txt");
      await mcp.text("download_file", {
        path: "/Legacy/names.txt",
        destination: kept,
      });
      expect(await readFile(kept)).toEqual(windows1252);
      await mcp.text("delete_permanently", { path: "/Legacy" });

      const grep = await mcp.text("grep", { pattern: "shipped" });
      expect(grep).toMatch(
        /\n--- begin matching lines (\w{12}) ---\n\/Docs\/plan\.md:2: DONE: shipped\n--- end matching lines \1 ---\n/u,
      );
      expect(
        await mcp.text("grep", {
          pattern: "^todo",
          regex: true,
          path: "/Docs",
          file_glob: "*.md",
        }),
      ).toContain("/Docs/plan.md:3: TODO: test it");

      const slow = "^(\\w+\\s?)*$";
      await mcp.text("write_file", {
        path: "/Slow/words.txt",
        content: `${"many words in one line ".repeat(20)}!`,
      });
      const [stopped, meanwhile] = await Promise.all([
        mcp.failure("grep", { pattern: slow, regex: true, path: "/Slow" }),
        mcp.text("list_folder", { path: "/Slow" }),
      ]);
      expect(stopped).toContain("The search was stopped");
      expect(meanwhile).toContain("words.txt");
      await mcp.text("delete_permanently", { path: "/Slow" });

      expect(
        await mcp.text("copy", { path: "/Docs", destination: "/Backup" }),
      ).toBe("Copied /Docs to /Backup/Docs (1 file(s), 42 B).");
      // A copy keeps every name, also those a download would change.
      await mcp.text("write_file", {
        path: "/Dots/.env.example",
        content: "KEY=\n",
      });
      await mcp.text("copy", { path: "/Dots", name: "Dots 2" });
      expect(await mcp.text("list_folder", { path: "/Dots 2" })).toMatch(
        /^\.env\.example /mu,
      );
      for (const path of ["/Dots", "/Dots 2"]) {
        await mcp.text("delete_permanently", { path });
      }
      expect(
        await mcp.text("read_file", { path: "/Backup/Docs/plan.md" }),
      ).toContain("DONE: shipped");
      expect(
        await mcp.text("copy", { path: "/Docs/plan.md", name: "plan-copy.md" }),
      ).toMatch(/^Copied \/Docs\/plan\.md to \/Docs\/plan-copy\.md/);
      expect(
        await mcp.failure("copy", {
          path: "/Docs/plan.md",
          name: "plan-copy.md",
        }),
      ).toMatch(/already exists/);

      await mcp.text("set_favorite", { path: "/Docs/plan.md" });
      expect(await mcp.text("list_folder", { view: "favorites" })).toContain(
        "plan.md",
      );
      const info = await mcp.text("file_info", { path: "/Docs/plan.md" });
      expect(info).toContain("Favorite: yes");
      expect(info).toContain(`Owner: ${username}`);
      expect(info).toContain("Shared with: nobody");
      expect(
        await mcp.text("set_favorite", {
          path: "/Docs/plan.md",
          favorite: false,
        }),
      ).toMatch(/no longer a favorite/);

      const created = await mcp.text("create_share_link", {
        path: "/Docs",
        expires_in_hours: 2,
      });
      const shareId = created.match(/id (shr_[A-Za-z0-9_-]+)/)?.[1];
      expect(created).toMatch(
        new RegExp(`${ORIGIN}/l/shr_[A-Za-z0-9_-]+#[A-Za-z0-9_-]{43}`),
      );
      expect(shareId).toBeTruthy();
      const links = await mcp.text("list_share_links", { path: "/Docs" });
      expect(links).toContain(shareId);
      expect(links).toContain("anyone with the link");
      expect(
        await mcp.text("update_share_link", {
          path: "/Docs",
          share_id: shareId,
          access: "account",
          never_expires: true,
        }),
      ).toContain("signed-in users, never expires");
      await mcp.text("revoke_share_link", { share_id: shareId });
      expect(await mcp.text("list_share_links", { path: "/Docs" })).toContain(
        "has no share links",
      );

      const peer = await startServer(peerUsername, peerPassword, ownFolders);
      peerChild = peer.child;
      try {
        const fingerprint = (await peer.mcp.text("account_info")).match(
          /^Key fingerprint: ([A-Za-z0-9_-]{43})$/mu,
        )?.[1];
        expect(fingerprint).toBeTruthy();
        const unconfirmed = await mcp.failure("share_with_user", {
          path: "/Docs",
          username: peerUsername,
        });
        expect(unconfirmed).toContain("is not confirmed by this vault yet");
        const mismatch = await mcp.failure("share_with_user", {
          path: "/Docs",
          username: peerUsername,
          fingerprint: "AAAA",
        });
        expect(mismatch).toMatch(/does not match/);
        for (const message of [unconfirmed, mismatch]) {
          expect(message.replace(/\s/g, "")).not.toContain(fingerprint);
        }
        expect(
          await mcp.text("share_with_user", {
            path: "/Docs",
            username: peerUsername,
            fingerprint: fingerprint?.match(/.{1,4}/g)?.join(" "),
          }),
        ).toMatch(new RegExp(`^Shared /Docs with ${peerUsername}`));
        expect(await mcp.text("list_shares", { path: "/Docs" })).toContain(
          `- ${peerUsername}`,
        );
        expect(
          await mcp.text("share_with_user", {
            path: "/Docs",
            username: peerUsername,
            fingerprint,
          }),
        ).toContain("already shared");

        const shared = await peer.mcp.text("list_folder", { view: "shared" });
        expect(shared).toMatch(
          new RegExp(`^Docs/ .*, owner ${username}\\)$`, "mu"),
        );
        const docsId = idIn(shared, "Docs/");
        const inside = await peer.mcp.text("list_folder", {
          id: docsId,
          view: "shared",
        });
        const planId = idIn(inside, "plan.md");
        const read = await peer.mcp.text("read_file", { id: planId });
        expect(read).toContain("DONE: shipped");
        expect(read.split("\n")[0]).toContain(`, owner ${username})`);
        expect(
          await peer.mcp.text("grep", { id: planId, pattern: "shipped" }),
        ).toContain(`The file belongs to ${username}.`);
        expect(await peer.mcp.text("file_info", { id: docsId })).toContain(
          `Owner: ${username}`,
        );
        expect(
          await peer.mcp.failure("delete_permanently", { id: docsId }),
        ).toContain("“Docs” is not in the trash");
      } finally {
        peer.child.stdin?.end();
        peer.child.kill();
        peerChild = undefined;
      }

      expect(
        await mcp.text("unshare", { path: "/Docs", username: peerUsername }),
      ).toBe(`${peerUsername} no longer has access to /Docs.`);
      expect(await mcp.text("list_shares", { path: "/Docs" })).toContain(
        "is not shared with anyone",
      );

      expect(
        await mcp.text("move_to_trash", {
          paths: ["/Backup", "/Docs/plan-copy.md"],
        }),
      ).toMatch(/^Moved 2 of 2 item\(s\) to the trash/);
      const trash = await mcp.text("list_folder", { view: "trash" });
      const docsId = idIn(await mcp.text("list_folder"), "Docs/");
      expect(await mcp.failure("delete_permanently", { id: docsId })).toContain(
        "“Docs” is not in the trash, so it was not deleted.",
      );
      expect(await mcp.text("list_folder", { path: "/Docs" })).toContain(
        "plan.md",
      );
      const backupId = idIn(trash, "Backup/");
      expect(
        await mcp.text("delete_permanently", { ids: [backupId, "fil_none"] }),
      ).toMatch(
        new RegExp(
          `^Permanently deleted 1 of 2 item\\(s\\)\\.\n- Backup \\(id ${backupId}\\)\n1 could not be handled:\n- fil_none: `,
          "u",
        ),
      );

      // An item inside a trashed folder is not listed, but still has a name.
      await mcp.text("write_file", {
        path: "/Box/Inner/deep.txt",
        content: "deep",
      });
      const inner = await mcp.text("list_folder", { path: "/Box/Inner" });
      const deepId = idIn(inner, "deep.txt");
      await mcp.text("move_to_trash", { path: "/Box" });
      expect(await mcp.text("delete_permanently", { id: deepId })).toBe(
        `Permanently deleted 1 of 1 item(s).\n- deep.txt (id ${deepId})`,
      );
      expect(await mcp.text("empty_trash")).toMatch(
        /^Permanently deleted [1-9][0-9]* item\(s\)/,
      );
      expect(await mcp.text("list_folder", { view: "trash" })).toBe(
        "Trash: empty.",
      );
      expect(await mcp.text("empty_trash")).toBe("The trash is already empty.");

      const changes = await mcp.text("changes_since", { cursor });
      expect(changes).toMatch(/cursor: [0-9]+$/i);
      expect(changes).not.toBe(`Nothing changed.\nCursor: ${cursor}`);

      expect(await mcp.text("storage_usage")).toMatch(/^Used .* free\./);
      await mcp.text("update_profile", { display_name: "Agent Smith" });
      const picture = path.join(scratch, "picture.png");
      await writeFile(picture, "not a picture");
      expect(
        await mcp.failure("update_profile", { profile_image: picture }),
      ).toContain("Nothing was sent.");
      await writeFile(picture, Buffer.from(PIXEL_PNG, "base64"));
      await mcp.text("update_profile", { profile_image: picture });
      expect(
        await mcp.failure("update_profile", { trash_retention_minutes: 60 }),
      ).toContain("set_trash_retention");
      expect(await mcp.text("set_trash_retention", { minutes: 60 })).toMatch(
        /^The trash now keeps items for 1 hour\(s\)\./,
      );
      const account = await mcp.text("account_info");
      expect(account).toContain(`as ${username} (Agent Smith), admin, active.`);
      expect(account).toContain("Trash keeps items for 1 hour(s).");
    } catch (failure) {
      console.error(mcp.stderr.join(""));
      throw failure;
    }
  }, 600_000);

  it("shows people who are invited later what was added before", async () => {
    const [first, late] = await Promise.all([
      startServer(peerUsername, peerPassword, ownFolders),
      startServer(lateUsername, latePassword, ownFolders),
    ]);
    const share = async (session: McpClient, name: string) => {
      const fingerprint = (await session.text("account_info")).match(
        /^Key fingerprint: ([A-Za-z0-9_-]{43})$/mu,
      )?.[1];
      await mcp.text("share_with_user", {
        path: "/Crew",
        username: name,
        fingerprint,
      });
    };
    // The keys of a new item reach the people a moment after the item.
    const reads = (session: McpClient) =>
      expect
        .poll(
          async () => {
            try {
              const shared = await session.text("list_folder", {
                view: "shared",
              });
              const inside = await session.text("list_folder", {
                id: idIn(shared, "Crew/"),
                view: "shared",
              });
              return await session.text("read_file", {
                id: idIn(inside, "added.md"),
              });
            } catch (failure) {
              return String(failure);
            }
          },
          { timeout: 30_000, interval: 500 },
        )
        .toContain("added later\n");
    try {
      await mcp.text("write_file", { path: "/Crew/start.md", content: "a\n" });
      await share(first.mcp, peerUsername);
      await mcp.text("write_file", {
        path: "/Crew/added.md",
        content: "added later\n",
      });
      await reads(first.mcp);

      await share(late.mcp, lateUsername);
      await reads(late.mcp);
      await reads(first.mcp);

      // The one who stays gets new keys when the other one leaves.
      await mcp.text("unshare", { path: "/Crew", username: peerUsername });
      await reads(late.mcp);
    } finally {
      for (const { child: server } of [first, late]) {
        server.stdin?.end();
        server.kill();
      }
    }
  }, 300_000);

  it("stays right while another session changes the same vault", async () => {
    const other = await startServer(username, password, ownFolders);
    try {
      const file = "/Desk/Plans/notes.md";
      await mcp.text("write_file", { path: file, content: "one\n" });
      await mcp.text("write_file", { path: "/Desk/keep.md", content: "keep" });
      expect(await mcp.text("read_file", { path: file })).toContain("one\n");

      // New content, though this session still holds the old one.
      await other.mcp.text("edit_file", {
        path: file,
        edits: [{ old_text: "one", new_text: "two" }],
      });
      expect(await mcp.text("read_file", { path: file })).toContain("two\n");
      expect(await mcp.text("grep", { pattern: "two", path: "/Desk" })).toMatch(
        /^1 matching/,
      );
      expect(
        await mcp.failure("edit_file", {
          path: file,
          edits: [{ old_text: "one", new_text: "three" }],
        }),
      ).toContain("not found in the file");

      // The path leads nowhere, then to another file of the same name.
      await other.mcp.text("rename", { path: "/Desk/Plans", new_name: "Old" });
      expect(await mcp.failure("read_file", { path: file })).toContain(
        "Nothing named “Plans” in /Desk.",
      );
      await other.mcp.text("write_file", { path: file, content: "new\n" });
      expect(await mcp.text("read_file", { path: file })).toContain("new\n");
      await mcp.text("move_to_trash", { path: file });
      expect(
        await mcp.text("read_file", { path: "/Desk/Old/notes.md" }),
      ).toContain("two\n");

      // Both edit the same file at once: an edit either lands or is refused.
      const log = "/Desk/log.md";
      await mcp.text("write_file", { path: log, content: "start\n" });
      const landed: string[] = [];
      for (let round = 0; round < 6; round += 1) {
        await Promise.all(
          [mcp, other.mcp].map(async (session, index) => {
            const line = `round ${round} session ${index}`;
            const result = await session.call("edit_file", {
              path: log,
              append: `${line}\n`,
            });
            if (!result.isError) landed.push(line);
          }),
        );
      }
      const lines = (await mcp.text("read_file", { path: log })).split("\n");
      // The first of the two always lands.
      expect(landed.length).toBeGreaterThanOrEqual(6);
      expect(lines.filter((line) => line.startsWith("round")).sort()).toEqual(
        landed.sort(),
      );

      // A batch reports each clash and repeats nothing.
      for (const name of ["a.md", "b.md", "c.md"]) {
        await mcp.text("write_file", {
          path: `/Desk/From/${name}`,
          content: name,
        });
      }
      await other.mcp.text("write_file", {
        path: "/Desk/To/b.md",
        content: "in the way",
      });
      const moved = await mcp.text("move", {
        paths: ["a.md", "b.md", "c.md", "a.md", "none.md"].map(
          (name) => `/Desk/From/${name}`,
        ),
        destination: "/Desk/To",
      });
      expect(moved).toContain("Moved 2 of 5 item(s).");
      expect(moved).toContain("- /Desk/From/a.md → /Desk/To/a.md");
      expect(moved).toContain("- /Desk/From/c.md → /Desk/To/c.md");
      expect(moved).toContain("Something named “b.md” already exists");
      expect(moved).toContain("a.md was named more than once.");
      expect(moved).toContain("Nothing named “none.md” in /Desk/From.");
      expect(await mcp.text("read_file", { path: "/Desk/To/b.md" })).toContain(
        "in the way",
      );
      await mcp.text("delete_permanently", { path: "/Desk" });
    } finally {
      other.child.stdin?.end();
      other.child.kill();
    }
  }, 300_000);

  it("ends its own session and removes its files when it stops", async () => {
    const { relay, url, seen } = await startRelay();
    const env = { ...ownFolders, AERALYTH_URL: url };
    try {
      const [first, second] = await Promise.all([
        startServer(username, password, env),
        startServer(username, password, env),
      ]);
      await first.mcp.text("write_file", {
        path: "/Stop/large.bin",
        content: randomBytes(12 * 1024 * 1024).toString("base64"),
        encoding: "base64",
      });
      await second.mcp.text("list_folder");
      const sessions = [...new Set(seen.map((request) => request.cookie))];
      const isSignedIn = async (cookie: string) => {
        const answer = await fetch(`${ORIGIN}/api/auth/me`, {
          headers: { Cookie: cookie },
        });
        return Boolean(((await answer.json()) as { user: unknown }).user);
      };
      const signedIn = async () => {
        const states = await Promise.all(
          sessions.filter(Boolean).map(isSignedIn),
        );
        return states.filter(Boolean).length;
      };
      expect(await signedIn()).toBe(2);

      // A copy holds decrypted files for as long as it takes.
      const partOfCopy = async () => {
        const names = await readdir(ownFolders.TMPDIR, { recursive: true });
        expect(names.some((name) => name.includes("large.bin"))).toBe(true);
      };
      const own = async (pid?: number) =>
        (await readdir(ownFolders.TMPDIR)).filter((name) =>
          name.startsWith(`aeralyth-mcp-${pid}-`),
        );
      void first.mcp.call("copy", { path: "/Stop", name: "Stop 2" });
      await vi.waitFor(partOfCopy, { timeout: 30_000, interval: 5 });
      first.child.kill("SIGTERM");
      const [code] = await once(first.child, "exit");
      expect(code).toBe(0);
      expect(await own(first.child.pid)).toEqual([]);
      expect(await signedIn()).toBe(1);

      // The other one goes on; what is left when it is killed goes later.
      void second.mcp.call("copy", { path: "/Stop", name: "Stop 3" });
      await vi.waitFor(partOfCopy, { timeout: 30_000, interval: 5 });
      second.child.kill("SIGKILL");
      await once(second.child, "exit");
      expect(await own(second.child.pid)).toHaveLength(1);
      const third = await startServer(username, password, env);
      await vi.waitFor(
        async () => expect(await own(second.child.pid)).toEqual([]),
        { timeout: 10_000 },
      );
      await third.mcp.text("list_folder");
      third.child.stdin?.end();
      await once(third.child, "exit");
      expect(seen.filter(({ path }) => path === "/api/auth/logout")).toEqual([
        expect.objectContaining({ status: 303 }),
        expect.objectContaining({ status: 303 }),
      ]);
      for (const path of ["/Stop", "/Stop 2", "/Stop 3"]) {
        await mcp.call("delete_permanently", { path });
      }
    } finally {
      relay.closeAllConnections();
      relay.close();
    }
  }, 300_000);

  it("replaces a file whose last replacement was never finished", async () => {
    const api = createApiFetch({
      origin: ORIGIN as string,
      userAgent: "aeralyth-mcp-e2e",
      storageFetch: fetch,
    });
    vi.stubGlobal("fetch", api.fetch);
    const client = new VaultCryptoClient(undefined, () =>
      startNodeVaultWorker(
        pathToFileURL(path.join(BUILD, "aeralyth-vault-worker.mjs")),
      ),
    );
    try {
      const { csrfToken } = (await signIn(client, username, password)).login;
      const file = "/retried.txt";
      await mcp.text("write_file", { path: file, content: "version 1" });
      const nodeId = idIn(
        await mcp.text("list_folder", { path: "/" }),
        "retried.txt",
      );
      const start = (generationNumber: number, large = false) =>
        initVaultUpload(csrfToken, {
          nodeId,
          parentId: null,
          entryType: "file",
          generationNumber,
          generationId: toBase64Url(new Uint8Array(randomBytes(16))),
          ciphertextLength: large ? 32 * 1024 * 1024 + 8_192 + 9 * 16 : 4_112,
          chunkCount: large ? 9 : 1,
        });
      const replace = async (version: number) => {
        await mcp.text("write_file", {
          path: file,
          content: `version ${version}`,
          overwrite: true,
        });
        expect(await mcp.text("read_file", { path: file })).toContain(
          `version ${version}`,
        );
      };

      const canceled = await start(2);
      await abortVaultUpload(csrfToken, canceled.uploadId);
      await replace(2);

      // The browser went away: the upload stays open and nobody cancels it.
      const abandoned = await start(3);
      await replace(3);
      await expect(
        getVaultContentUrl(
          csrfToken,
          abandoned.uploadId,
          Buffer.alloc(32).toString("base64"),
        ),
      ).rejects.toMatchObject({ status: 409 });

      expect((await start(4, true)).mode).toBe("multipart");
      await replace(4);
      await mcp.text("delete_permanently", { path: file });
    } finally {
      await client.close();
      vi.unstubAllGlobals();
    }
  }, 300_000);

  it("administers users and changes its own password", async () => {
    try {
      const invited = `mcp-inv-${randomBytes(3).toString("hex")}`;
      const created = `mcp-new-${randomBytes(3).toString("hex")}`;
      expect(
        await mcp.text("admin_invite_user", { username: invited }),
      ).toMatch(new RegExp(`${ORIGIN}/invite#[A-Za-z0-9_-]{32,}$`));
      expect(
        await mcp.failure("admin_invite_user", { username: invited }),
      ).toMatch(/already exists/);
      expect(
        await mcp.text("admin_rotate_invitation", { username: invited }),
      ).toMatch(new RegExp(`${ORIGIN}/invite#[A-Za-z0-9_-]{32,}$`));
      await mcp.text("admin_revoke_invitation", { username: invited });

      await mcp.text("admin_create_user", {
        username: created,
        password: `pw-${randomBytes(12).toString("base64url")}`,
      });
      await mcp.text("admin_update_user", {
        username: created,
        status: "disabled",
        display_name: "Temporary",
      });
      expect(await mcp.text("admin_list_users", { query: created })).toContain(
        `- ${created} (Temporary)  (user, disabled,`,
      );
      expect(await mcp.failure("admin_delete_user", { username })).toMatch(
        /own account/,
      );
      await mcp.text("admin_delete_user", { username: created });

      // Without a password the server makes one and says only where it is.
      const generated = `${created}-2`;
      const made = await mcp.text("admin_create_user", {
        username: generated,
      });
      const passwordFile = path.join(
        ownFolders.HOME,
        ".aeralyth-mcp",
        "passwords",
        `${generated}.txt`,
      );
      expect(made).toContain(passwordFile);
      const madePassword = (await readFile(passwordFile, "utf8")).trim();
      expect(made).not.toContain(madePassword);
      const newcomer = await startServer(generated, madePassword, ownFolders);
      try {
        expect(await newcomer.mcp.failure("list_folder")).toContain(
          "An administrator set the password of this account.",
        );
      } finally {
        newcomer.child.stdin?.end();
        newcomer.child.kill();
      }
      await mcp.text("admin_delete_user", { username: generated });
      expect(
        await mcp.text("admin_list_users", { query: created }),
      ).not.toContain(`- ${created}`);
      expect(await mcp.text("admin_storage_overview")).toMatch(/^\{/);

      const newPassword = `mcp-${randomBytes(18).toString("base64url")}`;
      expect(
        await mcp.text("change_password", { new_password: newPassword }),
      ).toMatch(/^Changed the password and saved it/);
      expect(
        await readFile(path.join(scratch, "stored-password"), "utf8"),
      ).toBe(newPassword);
      // The server signs in again with the new password on its own.
      expect(await mcp.text("list_folder", { path: "/Docs" })).toContain(
        "plan.md",
      );
      const refused = await startServer(
        peerUsername,
        `${peerPassword}x`,
        ownFolders,
      );
      try {
        expect(await refused.mcp.failure("list_folder")).toMatch(
          /The username or password was not accepted\..*older sign-in/u,
        );
      } finally {
        refused.child.stdin?.end();
        refused.child.kill();
      }
      const restarted = await startServer(username, newPassword, ownFolders);
      try {
        expect(
          await restarted.mcp.text("read_file", { path: "/Docs/plan.md" }),
        ).toContain("DONE: shipped");
      } finally {
        restarted.child.stdin?.end();
        restarted.child.kill();
      }
    } catch (failure) {
      console.error(mcp.stderr.join(""));
      throw failure;
    }
  }, 600_000);

  it("makes a new password itself and keeps it where it reads it", async () => {
    const file = path.join(scratch, "peer-password");
    await writeFile(file, peerPassword);
    const env = {
      ...ownFolders,
      AERALYTH_PASSWORD_COMMAND: `cat '${file}'`,
      AERALYTH_PASSWORD_STORE_COMMAND: `cat > '${file}'`,
    };
    const peer = await startServer(peerUsername, "", env);
    peerChild = peer.child;
    await peer.mcp.text("write_file", { path: "/mine.txt", content: "mine" });
    const output = await peer.mcp.text("change_password");
    const saved = await readFile(file, "utf8");
    expect(saved).not.toBe(peerPassword);
    expect(output).not.toContain(saved);
    expect(peer.mcp.stderr.join("")).not.toContain(saved);
    expect(await readdir(path.join(ownFolders.HOME, ".aeralyth-mcp"))).toEqual([
      "passwords",
    ]);
    expect(await peer.mcp.text("read_file", { path: "/mine.txt" })).toContain(
      "mine",
    );
    peer.child.stdin?.end();
    await once(peer.child, "exit");

    const restarted = await startServer(peerUsername, "", env);
    peerChild = restarted.child;
    expect(
      await restarted.mcp.text("read_file", { path: "/mine.txt" }),
    ).toContain("mine");
    const refused = await startServer(peerUsername, peerPassword, ownFolders);
    expect(await refused.mcp.failure("list_folder")).toContain(
      "was not accepted",
    );
    for (const { child } of [restarted, refused]) {
      child.stdin?.end();
      child.kill();
    }
  }, 300_000);
});
