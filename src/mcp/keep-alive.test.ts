import { describe, expect, it, vi } from "vitest";

import { createKeepAliveFetch } from "@/mcp/keep-alive";

type Sent = { method: string; agent: number | undefined };

function harness(answer: (sent: Sent, init: RequestInit) => Promise<Response>) {
  const clock = { now: 1_000_000 };
  const sent: Sent[] = [];
  const agents: Array<{ id: number; close: ReturnType<typeof vi.fn> }> = [];
  const send = createKeepAliveFetch({
    now: () => clock.now,
    firstAnswerMs: 20,
    createAgent: () => {
      const agent = {
        id: agents.length,
        close: vi.fn(async () => undefined),
        destroy: vi.fn(async () => undefined),
      };
      agents.push(agent);
      return agent;
    },
    fetch: (async (_input: unknown, init: RequestInit = {}) => {
      const { dispatcher } = init as { dispatcher?: { id: number } };
      const request = { method: init.method ?? "GET", agent: dispatcher?.id };
      sent.push(request);
      return answer(request, init);
    }) as typeof fetch,
  });
  return { clock, sent, agents, send };
}

const ok = async () => new Response("ok");
const url = "https://aeralyth.example/api/files";

describe("createKeepAliveFetch", () => {
  it("keeps its connections for a minute, by the wall clock", async () => {
    const { clock, sent, agents, send } = harness(ok);
    await send(url);
    clock.now += 45_000;
    await send(url);
    expect(sent.map((item) => item.agent)).toEqual([0, 0]);
    clock.now += 60_001;
    await send(url);
    expect(sent.at(-1)?.agent).toBe(1);
    expect(agents[0].close).toHaveBeenCalledOnce();
  });

  it("starts a change on a new connection after a pause", async () => {
    const { clock, sent, send } = harness(ok);
    await send(url);
    await send(url, { method: "POST" });
    clock.now += 5_000;
    await send(url, { method: "POST" });
    expect(sent.map((item) => item.agent)).toEqual([0, 0, 1]);
  });

  it("repeats a GET when a kept connection turns out to be dead", async () => {
    const { clock, sent, send } = harness(async ({ agent }, init) => {
      if (agent !== 0 || clock.now === 1_000_000) return new Response("ok");
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        );
      });
    });
    await send(url);
    clock.now += 10_000;
    expect(await (await send(url)).text()).toBe("ok");
    expect(sent.map((item) => item.agent)).toEqual([0, 0, 1]);
  });

  it("never sends a change twice", async () => {
    const { clock, sent, send } = harness(async ({ method }) => {
      if (method === "POST") throw new TypeError("fetch failed");
      return new Response("ok");
    });
    await send(url);
    clock.now += 10_000;
    await expect(send(url, { method: "POST" })).rejects.toThrow("fetch failed");
    expect(sent.filter((item) => item.method === "POST")).toHaveLength(1);
  });

  it("does not repeat a request its caller canceled", async () => {
    const { clock, sent, send } = harness(async (_sent, init) => {
      init.signal?.throwIfAborted();
      return new Response("ok");
    });
    await send(url);
    clock.now += 10_000;
    const signal = AbortSignal.abort(new Error("canceled"));
    await expect(send(url, { signal })).rejects.toThrow("canceled");
    expect(sent).toHaveLength(2);
  });

  it("works without an agent of its own", async () => {
    const base = vi.fn(async () => new Response("ok"));
    const send = createKeepAliveFetch({
      fetch: base as unknown as typeof fetch,
      createAgent: () => null,
    });
    await send(url, { method: "POST" });
    expect(base).toHaveBeenCalledWith(url, { method: "POST" });
  });
});
