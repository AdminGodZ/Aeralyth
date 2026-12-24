import { spawnSync } from "node:child_process";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  generatePassword,
  PasswordStore,
  passwordSourceFrom,
  writeSecretFile,
} from "@/mcp/password-store";

const OLD = "the password before";
const NEW = "the password after";

let folder: string;
let saved: string;
beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "aeralyth-test-"));
  saved = OLD;
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const source = {
  read: async () => saved,
  save: async (password: string) => {
    saved = password;
  },
};
const storeFor = (from: ConstructorParameters<typeof PasswordStore>[0]) =>
  new PasswordStore(from, folder, "https://vault.test\nuser");
/** Rewrites what the file of an unfinished change says about its process. */
async function rewriteKept(change: { pid?: number; startedAt?: number }) {
  const [name] = await readdir(folder);
  const file = path.join(folder, name);
  const kept = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...kept, ...change }));
}

describe("the configured password", () => {
  it("is read and saved by commands, without their output in errors", async () => {
    const file = path.join(folder, "password");
    const commands = passwordSourceFrom({
      AERALYTH_PASSWORD_COMMAND: `cat '${file}'`,
      AERALYTH_PASSWORD_STORE_COMMAND: `cat > '${file}'`,
    });
    const odd = 'ä "quoted" $HOME `id` \'\\';
    await commands.save?.(odd);
    expect(await commands.read()).toBe(odd);

    const failing = passwordSourceFrom({
      AERALYTH_PASSWORD_COMMAND: "echo hunter2; echo hunter2 >&2; exit 3",
      AERALYTH_PASSWORD_STORE_COMMAND: "cat; cat >&2; exit 4",
    });
    await expect(failing.read()).rejects.toThrow(
      /^AERALYTH_PASSWORD_COMMAND failed \(3\)\.$/u,
    );
    await expect(failing.save?.("hunter2")).rejects.toThrow(
      /^AERALYTH_PASSWORD_STORE_COMMAND failed \(4\)\.$/u,
    );
  });

  it("has to be configured", async () => {
    expect(() => passwordSourceFrom({})).toThrow(/AERALYTH_PASSWORD_COMMAND/u);
    const fixed = passwordSourceFrom({ AERALYTH_PASSWORD: OLD });
    expect(await fixed.read()).toBe(OLD);
    expect(storeFor(fixed).canSave).toBe(false);
  });
});

describe("generatePassword", () => {
  it("makes long passwords that differ", () => {
    const made = Array.from({ length: 200 }, generatePassword);
    expect(new Set(made).size).toBe(200);
    for (const password of made) {
      expect(password).toMatch(
        /^(?:[a-hjkmnp-z2-9]{5}-){4}[a-hjkmnp-z2-9]{5}$/u,
      );
    }
  });
});

describe("PasswordStore", () => {
  it("keeps the password before until the new one is confirmed", async () => {
    const store = storeFor(source);
    await store.replace(OLD, NEW);
    expect(saved).toBe(NEW);
    const [name] = await readdir(folder);
    const kept = await readFile(path.join(folder, name), "utf8");
    expect(kept).not.toContain(OLD);
    expect(kept).not.toContain(NEW);
    if (process.platform !== "win32") {
      expect((await stat(path.join(folder, name))).mode & 0o777).toBe(0o600);
    }
    // Another server, or this one after a restart, finds its way back.
    const other = storeFor(source);
    expect(await other.previous(NEW)).toBe(OLD);
    expect(await other.previous("something else")).toBeNull();
    await expect(other.replace(NEW, "third password")).rejects.toThrow(
      /earlier password change is not finished/u,
    );
    expect(saved).toBe(NEW);

    await store.finish();
    expect(await readdir(folder)).toEqual([]);
    expect(await store.previous(NEW)).toBeNull();
  });

  it("changes nothing when the new password is not saved", async () => {
    const failing = storeFor({
      ...source,
      save: async (password) => {
        if (password !== OLD) throw new Error("The keychain is locked.");
        saved = password;
      },
    });
    await expect(failing.replace(OLD, NEW)).rejects.toThrow(
      "nothing was changed: The keychain is locked.",
    );
    const elsewhere = storeFor({ ...source, save: async () => undefined });
    await expect(elsewhere.replace(OLD, NEW)).rejects.toThrow(
      /nothing was changed: what AERALYTH_PASSWORD_STORE_COMMAND saves is not what/u,
    );
    // One that changes what it saves is found out and undone as well.
    const cutting = storeFor({
      ...source,
      save: async (password) => {
        saved = password === OLD ? OLD : password.slice(0, 8);
      },
    });
    await expect(cutting.replace(OLD, NEW)).rejects.toThrow(/is not what/u);
    expect(saved).toBe(OLD);
    expect(await readdir(folder)).toEqual([]);
  });

  it("never loses the password when it cannot be put back", async () => {
    let calls = 0;
    const store = storeFor({
      ...source,
      save: async (password) => {
        calls += 1;
        if (calls > 1) throw new Error("The keychain is locked.");
        saved = password;
      },
    });
    await store.replace(OLD, NEW);
    const failure = await store.undo(OLD).catch((error: Error) => error);
    const file = path.join(folder, "current-password.txt");
    expect(String(failure)).toContain(file);
    expect(String(failure)).not.toContain(OLD);
    expect(await readFile(file, "utf8")).toBe(`${OLD}\n`);
  });

  it("finishes an interrupted change once a sign-in shows its result", async () => {
    await storeFor(source).replace(OLD, NEW);
    await storeFor(source).settle("saved", NEW);
    expect(saved).toBe(NEW);
    expect(await readdir(folder)).toEqual([]);
  });

  it("puts the password before back only when no change can follow", async () => {
    await storeFor(source).replace(OLD, NEW);
    // The request may still be on its way.
    await storeFor(source).settle("previous", OLD);
    expect(saved).toBe(NEW);
    expect(await storeFor(source).previous(NEW)).toBe(OLD);

    await rewriteKept({ startedAt: Date.now() - 60 * 60_000 });
    await storeFor(source).settle("previous", OLD);
    expect(saved).toBe(OLD);
    expect(await readdir(folder)).toEqual([]);
  });

  it("leaves a change alone that another server is making", async () => {
    await storeFor(source).replace(OLD, NEW);
    await rewriteKept({ pid: process.ppid });
    await storeFor(source).settle("saved", NEW);
    expect(await readdir(folder)).toHaveLength(1);
    const ended = spawnSync(process.execPath, ["-e", ""]).pid;
    await rewriteKept({ pid: ended });
    await storeFor(source).settle("saved", NEW);
    expect(await readdir(folder)).toEqual([]);
  });
});

describe("writeSecretFile", () => {
  it("writes private files and never over another one", async () => {
    const inside = path.join(folder, "passwords");
    const first = await writeSecretFile(inside, "friend", OLD);
    const second = await writeSecretFile(inside, "friend", NEW);
    expect([first, second].map((file) => path.basename(file))).toEqual([
      "friend.txt",
      "friend-2.txt",
    ]);
    expect(await readFile(first, "utf8")).toBe(`${OLD}\n`);
    expect(await readFile(second, "utf8")).toBe(`${NEW}\n`);
    if (process.platform !== "win32") {
      expect((await stat(inside)).mode & 0o777).toBe(0o700);
      expect((await stat(first)).mode & 0o777).toBe(0o600);
    }
  });
});
