import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  imageTypeOf,
  LocalAccess,
  MAX_PROFILE_IMAGE_BYTES,
  parseLocalFolders,
  readProfileImage,
} from "@/mcp/local-access";
import { collectLocalSelections } from "@/mcp/local-files";

let home: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(tmpdir(), "aeralyth-test-")));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function write(name: string, content: string | Uint8Array = "x") {
  const file = path.join(home, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

describe("configured folders", () => {
  it("reads a list like PATH and wants absolute folders", () => {
    expect(parseLocalFolders(undefined)).toEqual([]);
    expect(
      parseLocalFolders(["/srv/a", " /srv/b/../c "].join(path.delimiter)),
    ).toEqual(["/srv/a", "/srv/c"]);
    expect(() => parseLocalFolders("Downloads")).toThrow(/absolute paths/u);
  });

  it("allows everything when none are set", async () => {
    await new LocalAccess({ home }).requireAllowed("/etc/hosts");
  });

  it("judges a path by where its links lead", async () => {
    await write("shared/a.txt");
    await write("shared-too/b.txt");
    await write("other/c.txt");
    await symlink(path.join(home, "other"), path.join(home, "shared", "out"));
    await symlink(path.join(home, "shared"), path.join(home, "in"));
    const access = new LocalAccess({
      home,
      folders: [path.join(home, "shared")],
    });
    for (const allowed of [
      "shared",
      "shared/a.txt",
      "shared/new/deep/file.txt",
      "shared/..file",
      "in/a.txt",
      "in/new.txt",
    ]) {
      await access.requireAllowed(path.join(home, allowed));
    }
    for (const refused of [
      "",
      "other/c.txt",
      "shared-too/b.txt",
      "shared/../other/c.txt",
      "shared/out/c.txt",
      "shared/out/new.txt",
    ]) {
      await expect(
        access.requireAllowed(path.join(home, refused)),
        refused,
      ).rejects.toThrow(/outside the folders this server may use/u);
    }
  });
});

describe("private files", () => {
  const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc";

  async function refused(source: string, access = new LocalAccess({ home })) {
    const { selections } = await collectLocalSelections(
      path.join(home, source),
      { maxFiles: 100 },
    );
    return access.requireNotPrivate(selections).then(
      () => null,
      (failure: Error) => failure.message,
    );
  }

  it("wants a confirmation for keys and saved sign-in data", async () => {
    await write(".ssh/config");
    await write(".claude.json");
    await write("project/.mcp.json");
    await write("project/keys/id_ed25519");
    await write("project/keys/server.pem", key);
    await write("own/passwords/friend.txt");
    for (const source of [
      ".ssh",
      ".ssh/config",
      ".claude.json",
      "project/.mcp.json",
      "project/keys/id_ed25519",
      "project/keys/server.pem",
    ]) {
      expect(await refused(source), source).toMatch(
        /^Nothing was uploaded: 1 file\(s\).*include_private_files only if they agree/u,
      );
    }
    expect(await refused("project")).toContain("3 file(s)");
    expect(
      await refused(
        "own",
        new LocalAccess({ home, privateFolders: [path.join(home, "own")] }),
      ),
    ).toContain("friend.txt");
  });

  it("finds them behind a linked folder as well", async () => {
    await write(".ssh/known_hosts");
    await symlink(path.join(home, ".ssh"), path.join(home, "link"));
    expect(await refused("link/known_hosts")).toContain("known_hosts");
  });

  it("leaves ordinary files alone", async () => {
    await write("project/.env.example");
    await write("project/id_rsa.pub");
    await write("project/ca.pem", "-----BEGIN CERTIFICATE-----\nabc");
    await write("project/slides.key", "PK");
    await write("project/ssh/config");
    await write("project/.claude/settings.json");
    expect(await refused("project")).toBeNull();
  });
});

describe("profile pictures", () => {
  const png = Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    Buffer.from([0, 0, 0, 13]),
    Buffer.from("IHDR"),
    Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 1, 2, 3, 4]),
    Buffer.from([0, 0, 0, 0]),
    Buffer.from("IEND\xae\x42\x60\x82", "latin1"),
  ]);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
  const gif = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");
  const webp = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8L\x04\x00\x00\x00abcd");

  it("knows a picture by its bytes, not by its name", async () => {
    for (const [bytes, type] of [
      [png, "image/png"],
      [jpeg, "image/jpeg"],
      [gif, "image/gif"],
      [webp, "image/webp"],
    ] as const) {
      const image = await readProfileImage(await write("picture.txt", bytes));
      expect(image.type).toBe(type);
      expect(Buffer.from(await image.arrayBuffer())).toEqual(bytes);
    }
  });

  it("sends nothing that is no complete picture", async () => {
    for (const [index, bytes] of [
      "user:password",
      "",
      "<svg xmlns='http://www.w3.org/2000/svg'/>",
      png.subarray(0, 30),
      "GIF89a",
      "RIFF",
    ].entries()) {
      const file = await write(`${index}.png`, bytes);
      await expect(readProfileImage(file), String(index)).rejects.toThrow(
        /must be a PNG, JPEG, GIF or WebP image\. Nothing was sent/u,
      );
    }
    await expect(readProfileImage(home)).rejects.toThrow(/is not a file/u);
    expect(imageTypeOf(Buffer.alloc(0))).toBeNull();
  });

  it("refuses a picture the server would not take", async () => {
    const large = Buffer.concat([
      jpeg.subarray(0, 4),
      Buffer.alloc(MAX_PROFILE_IMAGE_BYTES),
      jpeg.subarray(-2),
    ]);
    await expect(
      readProfileImage(await write("large.jpg", large)),
    ).rejects.toThrow(/not be larger than 2 MB\. Nothing was sent/u);
  });
});
