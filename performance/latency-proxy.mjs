// A TCP proxy that gives loopback the latency and bandwidth of a real link.
//
// Loopback answers in microseconds, which hides exactly what the page-load
// work optimised: round trips. Every byte through this proxy is delayed by
// half the round trip in each direction, and bytes towards the browser share
// one downstream link of the configured speed. Unlike per-page throttling in
// the browser, this also covers workers and the realtime stream.

import { connect, createServer } from "node:net";

/**
 * Starts the proxy on an ephemeral loopback port and resolves to
 * `{ port, close }`. `target` is `{ host, port }`.
 */
export async function startLatencyProxy({
  target,
  latencyMs,
  downloadBytesPerSecond,
  uploadBytesPerSecond,
}) {
  const oneWayMs = latencyMs / 2;
  const links = {
    down: { bytesPerMs: downloadBytesPerSecond / 1000, freeAt: 0 },
    up: { bytesPerMs: uploadBytesPerSecond / 1000, freeAt: 0 },
  };
  const sockets = new Set();

  /** Forwards `from` to `to` through one direction of the shared link. */
  function pipeDelayed(from, to, link) {
    // One queue per direction, drained by a single timer: separate timers
    // with fractional delays are not guaranteed to fire in order, and bytes
    // must arrive in the order they were sent.
    const queue = [];
    let lastArrival = 0;
    let ended = false;
    let timer = null;
    const drain = () => {
      timer = null;
      const now = performance.now();
      while (queue.length && queue[0].arrival <= now) {
        const { chunk } = queue.shift();
        if (!to.destroyed) to.write(chunk);
      }
      if (queue.length) {
        timer = setTimeout(drain, queue[0].arrival - now);
      } else if (ended && !to.destroyed) {
        to.end();
      }
    };
    from.on("data", (chunk) => {
      const now = performance.now();
      const transmitMs =
        link.bytesPerMs > 0 ? chunk.length / link.bytesPerMs : 0;
      const departure = Math.max(now, link.freeAt) + transmitMs;
      link.freeAt = departure;
      lastArrival = Math.max(departure + oneWayMs, lastArrival);
      queue.push({ arrival: lastArrival, chunk });
      timer ??= setTimeout(drain, lastArrival - now);
    });
    from.on("end", () => {
      ended = true;
      if (!timer) drain();
    });
  }

  const server = createServer((client) => {
    const upstream = connect(target);
    sockets.add(client);
    sockets.add(upstream);
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    pipeDelayed(client, upstream, links.up);
    pipeDelayed(upstream, client, links.down);
    const close = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on("error", close).on("close", close);
    upstream.on("error", close).on("close", close);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: server.address().port,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
