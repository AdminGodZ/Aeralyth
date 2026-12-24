/**
 * Node's fetch closes a connection four seconds after its last request. An
 * agent's calls are usually further apart than that, because the model thinks
 * in between, so nearly every call would pay for new TCP and TLS handshakes
 * to the API and to storage. This fetch keeps idle connections for a minute.
 *
 * A connection kept that long can die unnoticed: the laptop slept, or moved to
 * another network. Requests on it would hang until TCP gives up. So
 * connections idle for longer by the wall clock are never used again; a GET
 * that follows a pause is sent once more on a new connection when nothing
 * comes back; and a change, which must not be sent twice, starts on a new
 * connection after a pause as it always has.
 */
import type { LookupFunction } from "node:net";

const KEEP_ALIVE_MS = 60_000;
/** What Node does by itself; a pause within it needs no extra care. */
const DEFAULT_KEEP_ALIVE_MS = 4_000;
const FIRST_ANSWER_MS = 5_000;

type Agent = { close(): Promise<void>; destroy(): Promise<void> };
type AgentOptions = {
  /** How to connect, such as the lookup that finds a host's addresses. */
  connect?: { lookup: LookupFunction };
};
type AgentConstructor = new (
  options: AgentOptions & {
    keepAliveTimeout: number;
    keepAliveMaxTimeout: number;
  },
) => Agent;

export type KeepAliveOptions = {
  fetch?: typeof fetch;
  createAgent?: () => Agent | null;
  now?: () => number;
  firstAnswerMs?: number;
};

export function createKeepAliveFetch({
  fetch: baseFetch = globalThis.fetch.bind(globalThis),
  createAgent = () => createNodeAgent(),
  now = Date.now,
  firstAnswerMs = FIRST_ANSWER_MS,
}: KeepAliveOptions = {}): typeof fetch {
  let agent: Agent | null = null;
  let lastUsed = 0;

  /** Leaves the current connections to the requests still using them. */
  const retire = (used: Agent | null) => {
    if (used && agent === used) {
      agent = null;
      void used.close().catch(() => undefined);
    }
  };

  const send = async (
    input: RequestInfo | URL,
    init: RequestInit | undefined,
  ): Promise<Response> => {
    agent ??= createAgent();
    lastUsed = now();
    try {
      return await baseFetch(input, {
        ...init,
        ...(agent ? { dispatcher: agent } : {}),
      } as RequestInit);
    } finally {
      lastUsed = now();
    }
  };

  return (async (input, init) => {
    const pause = now() - lastUsed;
    if (pause <= DEFAULT_KEEP_ALIVE_MS) return send(input, init);
    const method = init?.method?.toUpperCase() ?? "GET";
    const repeatable =
      (method === "GET" || method === "HEAD") && !(input instanceof Request);
    if (pause > KEEP_ALIVE_MS || !repeatable) retire(agent);
    const used = agent;
    if (!used) return send(input, init);

    const first = new AbortController();
    const abort = () => first.abort(init?.signal?.reason);
    if (init?.signal?.aborted) abort();
    else init?.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => first.abort(), firstAnswerMs);
    try {
      return await send(input, { ...init, signal: first.signal });
    } catch (failure) {
      if (init?.signal?.aborted) throw failure;
      retire(used);
      return send(input, init);
    } finally {
      clearTimeout(timer);
    }
  }) as typeof fetch;
}

/**
 * Another agent of the kind the built-in fetch uses. Node does not export
 * the class, only the instance, and mixing in one from the npm package would
 * tie this file to a matching version. Node creates the instance on the first
 * fetch; until then, and where there is none, fetch works as usual.
 */
export function createNodeAgent(options: AgentOptions = {}): Agent | null {
  const globals = globalThis as unknown as Record<symbol, object | undefined>;
  for (const version of [2, 1]) {
    const current = globals[Symbol.for(`undici.globalDispatcher.${version}`)];
    if (current?.constructor.name !== "Agent") continue;
    try {
      return new (current.constructor as AgentConstructor)({
        ...options,
        keepAliveTimeout: KEEP_ALIVE_MS,
        keepAliveMaxTimeout: KEEP_ALIVE_MS,
      });
    } catch {
      return null;
    }
  }
  return null;
}
