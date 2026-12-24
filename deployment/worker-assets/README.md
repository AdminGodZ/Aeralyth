# Immutable worker releases

This directory is a release archive, checked into Git. Every gzip filename names
the SHA-256 of the original bytes. `npm run worker:build` archives new bundles and
restores all retained JavaScript and WebAssembly assets into `public/workers`.
Docker copies that complete directory into the runtime image. A fresh builder
therefore serves an older tab's original worker URL, including that worker's ZIP
codec and WASM dependencies, after a new release replaces the container.

Commit new `.gz` files together with both `src/generated/*-assets.ts` manifests
after building. CI runs `worker:verify-release` after generation and rejects a
release whose current assets are not committed. Never change bytes behind an
existing hash, redirect an old URL to a new worker, or include `.worker-reports`
in public assets. Reports contain private source maps and esbuild input metadata.

Tabs opened within the previous 30 days keep working, which is as long as a
session lasts. `superseded.json` says on which day each asset stopped being
current. `npm run worker:build` adds the day for assets the new build replaces and
removes files replaced more than 37 days before the latest replacement: the 30
days, and a week in which a finished build can reach production. Age is measured
from that day and not from the day of the build, so building the same commit
later gives the same archive. An asset that others load, such as the ZIP codec, is
always replaced on the same day as those or later, so it never leaves first. The
list keeps the day of removed files, which is why they may be gone.

The frontend job in CI compares the archive with the commit before, which on a
pull request is the base branch: files that are there never change and only leave
when they are old enough, days never move back, a new day is at most a week old,
and a new file is one the build of that commit produces. When you try out several
versions of a worker, remove the `.gz` files of those that were never released,
together with their lines in `superseded.json`.

Asset retention preserves protocol identity. The browser never substitutes a
current worker for an unavailable version. A worker that cannot start must fail
its caller explicitly; the vault recovery flow clears dependent sessions and
requires a fresh unlock. An update must never silently reload a page that holds
unsaved state or a live transfer. Future backend protocol-breaking changes must
retain compatibility for the same 30-day window or explicitly coordinate a safe
user-driven update. Next's deployment identifier alone does not cover these
custom worker URLs.

The days before December 24, 2026 come from the Git history. Workers replaced
between December 16 and 23 carry December 24, because no deployment in between
reached production.
