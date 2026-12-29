// Streams decrypted downloads straight into the browser's download manager.
//
// Browsers without a save dialog for web pages (Brave, Firefox, Safari) used
// to stage the whole plaintext in origin-private storage before handing it
// to the browser, which fails once a file exceeds the site's storage quota.
// The page transfers a ReadableStream here and then navigates to
// /download-stream/<id>; this worker answers that navigation with the stream
// as an attachment, so the browser saves it as it arrives and nothing is kept
// in site storage.
//
// It also feeds the video and audio preview. A player only asks a service
// worker for its bytes from a page inside the worker's scope, so the preview
// puts the player in an empty frame at /download-stream/player/<id>. Each byte
// range the player requests is passed to that frame, where the app answers
// with decrypted bytes. The worker keeps nothing between requests, so it does
// not matter when the browser stops it.
//
// Scope is /download-stream/ only: this worker never sees app pages or API
// requests, and it caches nothing.

const SCOPE_PATH = "/download-stream/";
const PLAYER_PATH = `${SCOPE_PATH}player/`;
const MEDIA_PATH = `${SCOPE_PATH}media/`;
const ID_PATTERN = /^[0-9a-f]{32}$/;
// The only types a player needs; it goes by the contents of an untyped one.
// Anything else, such as a web page, could do more than play.
const MEDIA_TYPE_PATTERN =
  /^(?:(?:audio|video)\/[a-z0-9][a-z0-9.+-]*|application\/(?:mp4|ogg|octet-stream))$/;
// A registered stream that is never requested is released, so an abandoned
// download cannot pin the page's decryption pipeline.
const UNCLAIMED_TIMEOUT_MS = 30_000;

const pending = new Map();

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("message", (event) => {
  if (event.origin !== self.location.origin) return;
  const data = event.data;
  // Tells a page apart from an older worker, which cannot feed a player.
  if (data?.type === "media-support" && data.port instanceof MessagePort) {
    data.port.postMessage({ type: "media-supported" });
    data.port.close();
    return;
  }
  // Pings carry no data; receiving them keeps this worker alive while a long
  // download streams.
  if (data?.type !== "download") return;
  const { id, fileName, size, stream, port } = data;
  if (
    typeof id !== "string" ||
    !ID_PATTERN.test(id) ||
    typeof fileName !== "string" ||
    !(stream instanceof ReadableStream) ||
    !(port instanceof MessagePort) ||
    (size !== null && !Number.isSafeInteger(size)) ||
    pending.has(id)
  ) {
    if (stream instanceof ReadableStream) stream.cancel().catch(() => {});
    if (port instanceof MessagePort) {
      port.postMessage({ type: "rejected" });
      port.close();
    }
    return;
  }
  const timer = setTimeout(() => {
    if (pending.get(id)?.stream !== stream) return;
    pending.delete(id);
    stream.cancel().catch(() => {});
    port.postMessage({ type: "expired" });
    port.close();
  }, UNCLAIMED_TIMEOUT_MS);
  pending.set(id, { fileName, size, stream, port, timer });
  port.postMessage({ type: "ready" });
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    url.origin !== self.location.origin ||
    !url.pathname.startsWith(SCOPE_PATH)
  ) {
    return;
  }
  if (url.pathname.startsWith(PLAYER_PATH)) {
    if (ID_PATTERN.test(url.pathname.slice(PLAYER_PATH.length)))
      event.respondWith(playerDocument());
    return;
  }
  if (url.pathname.startsWith(MEDIA_PATH)) {
    event.respondWith(mediaRange(event, url.pathname.slice(MEDIA_PATH.length)));
    return;
  }
  const id = url.pathname.slice(SCOPE_PATH.length);
  const entry = pending.get(id);
  // Unknown ids fall through to the server, which answers 204 so the page
  // stays where it is.
  if (!entry) return;
  pending.delete(id);
  clearTimeout(entry.timer);
  entry.port.postMessage({ type: "started" });
  entry.port.close();

  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Content-Disposition": contentDisposition(entry.fileName),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  // The exact length lets the browser show progress and remaining time.
  if (entry.size !== null) headers.set("Content-Length", String(entry.size));
  event.respondWith(new Response(entry.stream, { headers }));
});

// A page of another site that opens one of these addresses in a window keeps no
// hold on that window, the same as with every page of the app.
const OPENER_POLICY = { "Cross-Origin-Opener-Policy": "same-origin" };

// An empty document that may load media from this site and nothing else.
function playerDocument() {
  return new Response("<!doctype html><title>Preview</title>", {
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; media-src 'self'; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...OPENER_POLICY,
    },
  });
}

async function mediaRange(event, id) {
  const failed = (status) =>
    new Response(null, {
      status,
      headers: { "Cache-Control": "no-store", ...OPENER_POLICY },
    });
  const range = /^bytes=(\d+)-(\d*)$/.exec(
    event.request.headers.get("Range") ?? "",
  );
  if (!ID_PATTERN.test(id) || !range) return failed(416);
  // Only the frame holding this player may answer, and only for its own file.
  const frames = await self.clients.matchAll({ type: "window" });
  const frame = frames.find(
    (client) => new URL(client.url).pathname === `${PLAYER_PATH}${id}`,
  );
  if (!frame) return failed(404);
  const channel = new MessageChannel();
  const answer = new Promise((resolve) => {
    channel.port1.onmessage = (message) => resolve(message.data);
    // A seek abandons the range; the app then stops fetching it first.
    event.request.signal.addEventListener("abort", () => {
      channel.port1.postMessage({ type: "cancel" });
      resolve(null);
    });
  });
  frame.postMessage(
    {
      type: "media-range",
      start: Number(range[1]),
      end: range[2] ? Number(range[2]) + 1 : null,
    },
    [channel.port2],
  );
  const read = await answer;
  channel.port1.close();
  if (!(read?.blob instanceof Blob)) return failed(404);
  if (!MEDIA_TYPE_PATTERN.test(read.type)) return failed(415);
  // Shorter than asked when the rest has not arrived; players ask again.
  return new Response(read.blob, {
    status: 206,
    headers: {
      "Content-Type": read.type,
      "Content-Length": String(read.blob.size),
      "Content-Range": `bytes ${read.start}-${read.start + read.blob.size - 1}/${read.size}`,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function contentDisposition(fileName) {
  const fallback =
    Array.from(fileName, (character) => {
      const code = character.charCodeAt(0);
      return code < 0x20 || code > 0x7e || '"\\'.includes(character)
        ? "_"
        : character;
    }).join("") || "download";
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
