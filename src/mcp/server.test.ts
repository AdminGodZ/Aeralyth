import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { TemporaryFiles } from "@/mcp/temporary-files";

/** The built server as a process of its own, with an API that says little. */
describe.skipIf(process.platform === "win32")("the server process", () => {
  let folder: string;
  let temporary: string;
  let api: Server;
  let origin: string;
  const requests: string[] = [];
  const children: ChildProcess[] = [];

  beforeAll(async () => {
    folder = await realpath(
      await mkdtemp(path.join(tmpdir(), "aeralyth-test-")),
    );
    temporary = path.join(folder, "tmp");
    await mkdir(temporary);
    execFileSync(process.execPath, [
      "scripts/build-mcp.mjs",
      path.join(folder, "build"),
    ]);
    // Accepts connections and never answers, like a network that is gone.
    api = createServer((request) => {
      requests.push(request.url ?? "");
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  }, 60_000);
  afterAll(async () => {
    for (const child of children) child.kill("SIGKILL");
    api.closeAllConnections();
    api.close();
    await rm(folder, { recursive: true, force: true });
  });

  function start(env: Record<string, string> = {}) {
    const child = spawn(
      process.execPath,
      [path.join(folder, "build", "aeralyth-mcp.mjs")],
      {
        env: {
          NODE_ENV: "production",
          PATH: process.env.PATH,
          HOME: folder,
          TMPDIR: temporary,
          AERALYTH_URL: origin,
          AERALYTH_USERNAME: "user",
          AERALYTH_PASSWORD: "password",
          ...env,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    children.push(child);
    const output = { stderr: "" };
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      output.stderr += chunk;
    });
    return { child, output };
  }

  it("removes what a killed one left behind when it starts", async () => {
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    const files = new TemporaryFiles(temporary);
    const own = path.dirname(files.createFolder());
    const left = own.replace(`-mcp-${process.pid}-`, `-mcp-${pid}-`);
    expect(left).not.toBe(own);
    await mkdir(path.join(left, "copy"), { recursive: true });
    await writeFile(path.join(left, "copy", "a.txt"), "decrypted");
    const { child } = start();
    await vi.waitFor(
      async () =>
        expect(await readdir(temporary)).toEqual([path.basename(own)]),
      { timeout: 5_000 },
    );
    files.removeAllNow();
    child.kill();
    await once(child, "exit");
  }, 20_000);

  it.each(["SIGTERM", "SIGINT", "SIGHUP", "stdin"] as const)(
    "ends soon after %s, also without an answer from Aeralyth",
    async (how) => {
      requests.length = 0;
      const { child } = start();
      await vi.waitFor(() => expect(requests).toHaveLength(1), {
        timeout: 5_000,
      });
      const startedAt = performance.now();
      if (how === "stdin") child.stdin.end();
      else child.kill(how);
      const [code, signal] = await once(child, "exit");
      expect([code, signal]).toEqual([0, null]);
      expect(performance.now() - startedAt).toBeLessThan(3_000);
    },
    20_000,
  );

  it("says what is wrong with its settings and stops", async () => {
    for (const [env, message] of [
      [{ AERALYTH_LOCAL_FOLDERS: "Downloads" }, "AERALYTH_LOCAL_FOLDERS"],
      [{ AERALYTH_STORAGE_URL: "bucket" }, "AERALYTH_STORAGE_URL"],
      [{ AERALYTH_PASSWORD: "" }, "AERALYTH_PASSWORD_COMMAND"],
    ] as const) {
      const { child, output } = start(env);
      const [code] = await once(child, "close");
      expect(code).toBe(1);
      expect(output.stderr).toContain(message);
    }
  }, 20_000);
});
