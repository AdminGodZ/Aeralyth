import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VaultWorkerError } from "@/features/vault/vault-client";
import { VaultOperations } from "@/mcp/operations";
import { AeralythSession, type Connection } from "@/mcp/session";

type Node = {
  id: string;
  name: string;
  parentId: string | null;
  entryType: "file" | "folder";
};

/** A server with unencrypted entries, so that names need no vault worker. */
class FakeServer {
  readonly nodes = new Map<string, Node>();
  readonly requests: string[] = [];
  /** While set, answers wait for it and use the vault as it is afterwards. */
  hold: Promise<void> | null = null;

  add(id: string, name: string, parentId: string | null, file = false) {
    const entryType = file ? "file" : "folder";
    this.nodes.set(id, { id, name, parentId, entryType });
  }

  readonly fetch = vi.fn(async (input: string) => {
    const url = new URL(input, "http://vault.test");
    const folder = url.searchParams.get("folder");
    this.requests.push(folder ?? "/");
    await this.hold;
    if (folder && !this.nodes.has(folder)) {
      return new Response("Folder not found", { status: 404 });
    }
    const limit = Number(url.searchParams.get("limit"));
    const after = Number(url.searchParams.get("cursor") ?? 0);
    const children = [...this.nodes.values()].filter(
      (node) => node.parentId === folder,
    );
    const hasMore = children.length > after + limit;
    return Response.json({
      entries: children.slice(after, after + limit).map((node) => ({
        ...node,
        e2eeState: "legacy",
        state: "active",
        sizeBytes: 1,
        vaultRecordHash: null,
        vaultRecordVersion: null,
        vaultGenerationId: null,
      })),
      breadcrumbs: [],
      hasMore,
      nextCursor: hasMore ? String(after + limit) : null,
    });
  });
}

describe("path lookups", () => {
  let server: FakeServer;
  let session: AeralythSession;
  let operations: VaultOperations;

  beforeEach(() => {
    server = new FakeServer();
    vi.stubGlobal("fetch", server.fetch);
    session = new AeralythSession({
      origin: "http://vault.test",
      username: "user",
      password: async () => "password",
      startWorker: () => {
        throw new Error("No worker is needed here.");
      },
      log: () => undefined,
    });
    const signedIn = { csrfToken: "csrf", signedInAt: Date.now() };
    vi.spyOn(session, "connect").mockResolvedValue(
      signedIn as unknown as Awaited<ReturnType<AeralythSession["connect"]>>,
    );
    operations = new VaultOperations(session);
    server.add("a", "A", null);
    server.add("b", "B", "a");
    server.add("note", "note.md", "b", true);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const run = <Result>(
    work: (connection: Connection) => Promise<Result>,
    readOnly = true,
  ) => session.run(work, { repeatable: true, readOnly });
  const idOf = (path: string, readOnly = true) =>
    run(
      async (connection) => (await operations.resolve(connection, { path })).id,
      readOnly,
    );

  it("asks for every level of a known path at once", async () => {
    expect(await idOf("/A/B/note.md")).toBe("note");
    expect(server.requests).toEqual(["/", "a", "b"]);

    server.requests.length = 0;
    const gate = Promise.withResolvers<void>();
    server.hold = gate.promise;
    const lookup = idOf("/A/B/note.md");
    await vi.waitFor(() => expect(server.requests).toEqual(["/", "a", "b"]));
    gate.resolve();
    expect(await lookup).toBe("note");
    expect(server.requests).toHaveLength(3);
  });

  it("follows a folder that was replaced by another of the same name", async () => {
    await idOf("/A/B/note.md");
    server.add("a", "Old A", null);
    server.add("a2", "A", null);
    server.add("b2", "B", "a2");
    server.add("note2", "note.md", "b2", true);
    expect(await idOf("/A/B/note.md")).toBe("note2");
    expect(await idOf("/Old A/B/note.md")).toBe("note");
  });

  it("does not find an item under a path it has left", async () => {
    await idOf("/A/B/note.md");
    server.add("b", "Renamed", "a");
    await expect(idOf("/A/B/note.md")).rejects.toThrow(
      "Nothing named “B” in /A.",
    );
    expect(await idOf("/A/Renamed/note.md")).toBe("note");
    server.nodes.delete("note");
    await expect(idOf("/A/Renamed/note.md")).rejects.toThrow(
      "Nothing named “note.md” in /A/Renamed.",
    );
  });

  it("refuses a name that has become ambiguous", async () => {
    await idOf("/A/B/note.md");
    server.add("twin", "note.md", "b", true);
    await expect(idOf("/A/B/note.md")).rejects.toThrow("2 items named");
  });

  it("shares a listing under way between calls that only read", async () => {
    const [first, second] = await Promise.all([idOf("/A"), idOf("/A")]);
    expect([first, second]).toEqual(["a", "a"]);
    expect(server.requests).toEqual(["/"]);
    await idOf("/A");
    expect(server.requests).toEqual(["/", "/"]);
  });

  it("gives a changing call listings requested after it began", async () => {
    await Promise.all([idOf("/A"), idOf("/A", false)]);
    expect(server.requests).toEqual(["/", "/"]);
  });

  it("lists again after this process changed something", async () => {
    await run(async (connection) => {
      const read = () =>
        session.list(connection, { folderId: null, maxEntries: 100_000 });
      await read();
      await read();
      expect(server.requests).toEqual(["/"]);
      session.noteApiChange();
      server.add("c", "C", null);
      const listing = await read();
      expect(listing.entries.map((entry) => entry.name)).toEqual(["A", "C"]);
    });
    expect(server.requests).toEqual(["/", "/"]);
  });

  it("walks folders in breadth-first order and finds every match", async () => {
    for (let index = 0; index < 20; index += 1) {
      server.add(`f${index}`, `folder ${index}`, "a");
      server.add(`g${index}`, `deep ${index}`, `f${index}`);
      server.add(`h${index}`, `match ${index}.txt`, `g${index}`, true);
    }
    server.add("top", "match top.txt", "a", true);
    const search = (maxResults: number, maxFolders: number) =>
      run((connection) =>
        operations.search(
          connection,
          { path: "/" },
          { query: "MATCH", maxResults, maxFolders, progress: () => undefined },
        ),
      );
    const all = await search(100, 1_000);
    expect(all.matches.map((entry) => entry.path)).toEqual([
      "/A/match top.txt",
      ...Array.from(
        { length: 20 },
        (_, index) => `/A/folder ${index}/deep ${index}/match ${index}.txt`,
      ),
    ]);
    expect(all).toMatchObject({ foldersSearched: 43, complete: true });
    expect(await search(3, 1_000)).toMatchObject({ complete: false });
    expect((await search(3, 1_000)).matches).toHaveLength(3);
    expect(await search(100, 5)).toMatchObject({
      foldersSearched: 5,
      complete: false,
    });
  });

  it("reads a long folder completely, also when it changes in between", async () => {
    for (let index = 0; index < 250; index += 1) {
      server.add(`n${index}`, `item ${index}`, "b", true);
    }
    expect(await idOf("/A/B/item 249")).toBe("n249");
    server.nodes.delete("n3");
    server.add("late", "late", "b", true);
    expect(await idOf("/A/B/late")).toBe("late");
    expect(await idOf("/A/B/item 249")).toBe("n249");
    await expect(idOf("/A/B/item 3")).rejects.toThrow("Nothing named");
  });

  it("does not turn an edit of a vanished file into a new file", async () => {
    const upload = run((connection) =>
      (
        operations as unknown as {
          uploadSelections(
            connection: Connection,
            selections: Array<{ file: File; relativePath: string }>,
            parentFolderId: string | null,
            options: object,
          ): Promise<void>;
        }
      ).uploadSelections(
        connection,
        [{ file: new File(["text"], "gone.md"), relativePath: "gone.md" }],
        "b",
        {
          overwrite: true,
          signal: new AbortController().signal,
          progress: () => undefined,
          replaces: { id: "gone", recordHash: "hash" },
        },
      ),
    );
    await expect(upload).rejects.toThrow("node head changed");
    expect(server.requests).toEqual(["b"]);
  });

  it("opens a known folder again when the worker has dropped its key", async () => {
    await idOf("/A/B");
    const startEncryption = vi
      .fn()
      .mockRejectedValueOnce(
        new VaultWorkerError(
          "Unlock the parent folder first:b",
          "PARENT_KEY_REQUIRED",
        ),
      )
      .mockRejectedValueOnce(new Error("Encrypted with the parent's key."));
    const openNode = vi
      .spyOn(session, "openNode")
      .mockResolvedValue({} as never);
    const created = run(
      (connection) =>
        operations.ensureFolder(
          { ...connection, client: { startEncryption } as never },
          { path: "/A/B/New" },
          undefined,
        ),
      false,
    );
    await expect(created).rejects.toThrow("Encrypted with the parent's key.");
    expect(openNode.mock.calls.map(([, nodeId]) => nodeId)).toEqual(["b"]);
  });
});
