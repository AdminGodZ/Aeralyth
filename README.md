<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg">
  <img alt="Aeralyth — a simple, performant, self-hosted cloud" src=".github/assets/banner-light.svg" width="100%">
</picture>

<p align="center">
  <b>Your files. Your server. Your keys.</b><br>
  End-to-end encrypted cloud storage with a Rust core and a Next.js frontend.
</p>

<p align="center">
  <img alt="Next.js 16" src="https://img.shields.io/badge/Next.js-16-0a0a0a?style=flat-square&logo=nextdotjs&logoColor=white">
  <img alt="React 19" src="https://img.shields.io/badge/React-19-0a0a0a?style=flat-square&logo=react&logoColor=white">
  <img alt="Rust · Actix Web" src="https://img.shields.io/badge/Rust-Actix_Web-0a0a0a?style=flat-square&logo=rust&logoColor=white">
  <img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-0a0a0a?style=flat-square&logo=postgresql&logoColor=white">
  <img alt="S3 compatible" src="https://img.shields.io/badge/S3-compatible-0a0a0a?style=flat-square&logo=amazons3&logoColor=white">
  <img alt="End-to-end encrypted" src="https://img.shields.io/badge/E2EE-AES--256--GCM-f4b64d?style=flat-square">
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#deployment">Deployment</a> ·
  <a href="#agent-access-mcp">Agent access</a>
</p>

<br>

## Features

|                          |                                                                                                                                        |
| :----------------------- | :------------------------------------------------------------------------------------------------------------------------------------- |
| **Zero-knowledge vault** | Files and names are encrypted in a browser worker before they leave the device. The server and bucket only ever see ciphertext.        |
| **Fast transfers**       | Small files upload in batched requests, large ones stream straight to the bucket in parallel multipart chunks. Downloads resume.       |
| **Folders, end to end**  | Drop whole folders — `.gitignore` rules are honoured. Download any folder as a ZIP assembled locally, never on the server.             |
| **Share links**          | Links that open a file or folder in the browser, for anyone or for signed-in users. Their keys are deleted when they end.              |
| **Live everywhere**      | Changes stream to every open tab and device over server-sent events.                                                                   |
| **Trash & auto-lock**    | Configurable trash retention and a vault that locks itself after inactivity.                                                           |
| **Invite-only**          | No public sign-up: admins create accounts or send invitation links, and get a live storage overview.                                   |
| **Built to stay up**     | Bounded queues per route class, separate request and maintenance pools, and early `429` / `503 Retry-After` instead of piling up work. |

<details>
<summary><b>Cryptography at a glance</b></summary>
<br>

| Purpose            | Primitive                             |
| :----------------- | :------------------------------------ |
| Content encryption | AES-256-GCM, 4 MiB chunks             |
| Password → key     | Argon2id                              |
| Key wrapping       | HPKE · X25519 · HKDF-SHA256           |
| Record integrity   | Ed25519 signatures                    |
| Upload integrity   | Incremental SHA-256 of the ciphertext |

All crypto runs in a dedicated Web Worker. Signing in and opening the vault come from one Argon2id calculation, and the server only ever sees the half for signing in, so guessing a password costs as much there as it does at the vault. Names are padded before they are encrypted. Encryption cannot be turned off: `AERALYTH_E2EE_MODE` only chooses how plaintext from an earlier deployment is handled. `migrate` (the default) converts it as each account signs in, and `required` refuses to start while any remains.

Before you share with someone for the first time, you compare their key fingerprint with the one in their profile settings under **Security**. Your client signs that decision, and from then on it only encrypts share keys for people whose keys carry your own signature.

A new password replaces what opens the vault's main key, not the main key itself. Someone who holds both an old copy of the database and the password from that time can therefore still open it. If both may be in the wrong hands, move the files to a new account and delete the old one.

</details>

## Architecture

```text
                 ┌──────────────────────── Browser ─────────────────────────┐
                 │   Next.js UI    ·    Web Workers: encrypt · hash · zip    │
                 └───────────┬──────────────────────────────────┬───────────┘
                             │ pages · /api/*                    │ ciphertext
                             ▼                                   │ (presigned)
                 ┌───────── Caddy ─────────┐                     │
                 ▼                         ▼                     ▼
          Next.js server            Actix API (Rust) ───────▶ S3 bucket
          UI · SSR                  auth · sessions · tree
                                    shares · events · jobs
                                           │
                                           ▼
                                      PostgreSQL
```

The frontend owns the interface. The Actix API owns everything else: authentication, sessions, permissions, metadata, and storage access.

```text
src/app/         Next.js App Router
src/features/    vault, uploads, sharing, realtime, archive, …
backend/src/     Actix Web API
database/init/   numbered, immutable SQL migrations
deployment/      Caddy ingress and production config
```

## Quick start

> **Requires** Node.js, Rust (stable), Docker, and an S3-compatible bucket such as MinIO. The API does not start without one; see [`.env.example`](.env.example) for the `AWS_*` variables.

```bash
npm install
npm run db:up && npm run db:migrate   # PostgreSQL in Docker
npm run dev:api                       # Actix API  → http://127.0.0.1:8080
npm run dev                           # Next.js    → http://localhost:3000
```

Sign in with the development seed account **`aeralyth` / `aeralyth`**. It starts on the older sign-in, so the first attempt is not accepted: choose **Sign in with an older account** below the form and confirm. That upgrades the account, and from then on it signs in like any other.

During `next dev`, browser `/api/*` requests are proxied to the API. Point `AERALYTH_API_ORIGIN` elsewhere if Actix isn't on the default port. Without `DATABASE_URL`, the API uses the Docker database at `postgres://aeralyth:aeralyth@127.0.0.1:5432/aeralyth`.

<details>
<summary><b>Checks</b></summary>
<br>

```bash
npm run lint                                    # Biome
npm test                                        # Vitest
cargo test --manifest-path backend/Cargo.toml   # API
npm run build                                   # production build

curl http://127.0.0.1:8080/api/health/ready     # API + database readiness
```

</details>

## Configuration

In development only the S3 settings are required. In production, these matter:

| Variable                            | Purpose                                                                       |
| :---------------------------------- | :---------------------------------------------------------------------------- |
| `DATABASE_URL`                      | PostgreSQL connection string                                                  |
| `AERALYTH_STORAGE_BACKEND=s3`       | Store objects in S3, configured through the standard `AWS_*` variables        |
| `AERALYTH_E2EE_MODE`                | `migrate` (default) or `required`; `off` is rejected at startup               |
| `AERALYTH_SHARE_LINK_SECRET`        | **Required.** Generate once with `openssl rand -base64 32` and keep it stable |
| `AERALYTH_BOOTSTRAP_ADMIN_PASSWORD` | First deploy only — replaces the seed password (≥ 32 characters)              |
| `AERALYTH_COOKIE_SECURE`            | `false` in debug builds; `true` in release, as `__Host-aeralyth_session`      |
| `AERALYTH_TRUSTED_PROXY_RANGES`     | CIDRs whose `X-Forwarded-For` Caddy trusts (default `100.64.0.0/10`)          |
| `AERALYTH_EDGE_SECRET`              | Optional. Only requests that carry it get in (see the operational notes)      |
| `AERALYTH_API_DATABASE_URL`         | Optional. Database address for the API, instead of the role it gets by itself |

The production image refuses to start while any active account still uses the seed password, also after a browser upgraded that account. A disabled account that still has it gets a random one during the migrations, and the log names it. The first sign-in with the bootstrap password also goes through **Sign in with an older account**, which sends the password to the server once to upgrade the account. The full list, including pool sizes, admission budgets, and multipart tuning, lives in [`.env.example`](.env.example).

<details>
<summary><b>How the admission budgets fit together</b></summary>
<br>

- **Database** — request and maintenance pools are separate; treat their combined maximum as one per-instance PostgreSQL connection budget.
- **Passwords** — hashing runs in a bounded Rust worker queue, never holding a database connection.
- **Tree work** — the recursive budget (default `AERALYTH_DB_POOL_MAX - 2`) is split evenly between interactive browsing and bulk work like trash or delete, so a large delete never blocks navigation.
- **Changes** — a request takes one of the shared places (`AERALYTH_UPLOAD_CONTROL_CONCURRENCY`) only once it has arrived completely, so a slow connection never holds one. Requests that are still arriving have a memory budget of their own, per account and in total.
- **Share links** — requests for shared links have a small budget and database connections of their own, shared out by network address, so a busy link never slows down browsing or bulk work. Links that opened nothing in the last ten minutes get at most half of it, so made-up ones leave room for real ones.
- **Sign-in** — attempts are limited per network and per account. Only wrong passwords count toward an account's shared limit, and a browser or network that signed in to the account before keeps its own attempts when others have used that up. Confirming the password in a session spends the same attempts, and a session that gets it wrong five times in a row ends.
- **Visitors** — requests without a valid session share a generous budget per network address (12,000 a minute, `AERALYTH_VISITOR_REQUESTS_PER_ADDRESS_MINUTE`). With IPv6 that is a /64; the /56 around it gets twice as much and the /48 four times. Requests of signed-in people don't count and are never held up by it.
- **Uploads** — encrypted files up to 1 MiB are published in batches through the API (≤ 9 MiB per batch); larger files go from the browser straight to the bucket.
- **Storage** — provider calls have their own bounded queue; overflow sheds early with `503 Retry-After`.

</details>

## Deployment

One image runs **Caddy**, the standalone **Next.js** server, and the **Actix** API. Caddy routes `/api/*` straight to Actix and everything else to Next.js. PostgreSQL and the private S3 bucket stay separate resources.

The container starts as root only to give each of the three a user of its own. None of them has capabilities or can change a file of the image, and each sees only the variables listed for it in [`scripts/start-production.sh`](scripts/start-production.sh). A new variable has to be added there; the log names every `AERALYTH_*` variable that no part reads.

On [Railway](https://railway.com), migrations run as a pre-deploy command and a deployment only goes live once `/health/ready` passes. The settings for that are in `.railway/railway.ts`. Railway does not read the file itself: after a change to it, `railway config plan` shows what is different and `railway config apply` stores it. Variables, the database and the bucket are not part of it.

| File                                                         | Contents                                 |
| :----------------------------------------------------------- | :--------------------------------------- |
| [`.railway/railway.ts`](.railway/railway.ts)                 | Build and deploy settings                |
| [`Dockerfile`](Dockerfile)                                   | The production image                     |
| [`deployment/Caddyfile`](deployment/Caddyfile)               | Ingress routing                          |
| [`scripts/start-production.sh`](scripts/start-production.sh) | Users, variables and order of the parts  |
| [`scripts/storage-cors.mjs`](scripts/storage-cors.mjs)       | Prints the bucket CORS policy for a site |
| [`database/MIGRATIONS.md`](database/MIGRATIONS.md)           | Migration contract                       |

<details>
<summary><b>Operational notes</b></summary>
<br>

- Attach the public domain before applying the bucket CORS policy, which admits only that origin: `node scripts/storage-cors.mjs https://your-aeralyth.example > cors.json`.
- The database connection is encrypted whenever the server offers it. For a host outside this machine and private networks encryption is required, and `sslmode=disable` stops the start. `sslmode=verify-full` in `DATABASE_URL` also checks the server's certificate, against the system's authorities or the file in `sslrootcert`.
- The migration step creates a database role for the API, named after the owner with `_api` at the end, that can read and change rows but not the schema. Its password follows from the one in `DATABASE_URL`, so there is nothing to configure, and changing that one changes both with the next deployment. Where the role cannot be created, the log says so and the API uses `DATABASE_URL`. To choose the role yourself, set `AERALYTH_API_DATABASE_URL`.
- One address can have up to 1,200 pages rendered in a burst and 20 per second after that while signed in, and 300 and 5 per second otherwise. Beyond that the answer is `429` with `Retry-After`. IPv6 networks are counted as for the visitors' budget. Scripts, styles, workers, health checks and what other sites try to embed don't count.
- Caddy accepts only `GET` and `HEAD` for pages, at most 32 parameters in an address, and no compressed request bodies for the API. Other sites can link to pages and share link downloads, but not to the rest of the API.
- Behind Cloudflare, Railway reports Cloudflare's address as the client. Caddy then takes the visitor from `CF-Connecting-IP`, but only when the reported address is inside `AERALYTH_CLOUDFLARE_RANGES` (Cloudflare's published ranges by default); from any other address that header is ignored.
- On S3 providers that support lifecycle rules, `AERALYTH_S3_ABORT_INCOMPLETE_MULTIPART_DAYS=7` installs a prefix-scoped cleanup rule and relaxes the provider scan from hourly to daily. Railway buckets don't support lifecycle rules, so leave it unset there.
- Share links carry their key after the `#` of the address, which never reaches the server. A link that is turned off or reaches its expiry loses its keys, so it cannot be extended afterwards; create a new one instead.
- Links to unencrypted items exist only from before encryption. They open while `AERALYTH_E2EE_MODE=migrate` and only for viewing and downloading, whatever access they were created with. With `required` they no longer open.
- Changing `AERALYTH_SHARE_LINK_SECRET` doesn't break existing links. Owners of links to unencrypted items can no longer re-display those until they're replaced. It also makes the server forget which browsers and networks signed in before, which matters only while someone is guessing passwords, and changes the made-up salts it answers for names without an account, so someone who compares them with older ones can tell which names are real. Outside production, a server without this variable makes up a secret at every start.
- Refused passwords are logged as `password refused` with a `client` that stands for the network address. It stays the same for a day and can't be turned back into the address.
- `/health/*` tells only callers with the metrics token which version is running.
- Besides the storage quota, each account has an allowance for what its items and shares take in the database: `AERALYTH_METADATA_QUOTA_BYTES`, 2 GiB by default, which is room for roughly 800,000 items. Changing an item removes its earlier record, so only new items and shares add to it.
- Canceled, replaced and deleted objects count toward the storage quota until they are gone from the bucket. That usually takes seconds, and up to 20 minutes for an object whose upload address is still valid (`AERALYTH_STORAGE_PRESIGN_SECONDS` plus five minutes). To leave room for retries, up to 128 MiB of this space, at most 5% of the quota, is not counted.
- Files from before encryption that lie on the volume at `AERALYTH_STORAGE_PATH` are deleted after their migration, and every start looks again for ones that an earlier run missed. If a file can't be found, the log says so and `vault_migrations.last_error` keeps the note. Attach the volume that holds it and restart to have it deleted.
- Set `AERALYTH_ENABLE_NEXT_API_PROXY=true` only when running `next start` without the Caddy ingress.
- A CDN in front of Railway does not stop anyone from connecting to Railway's edge directly with the custom domain as the host name. Set `AERALYTH_ALLOWED_EDGE_RANGES` to the CDN's address ranges and Caddy answers 403 to every other caller, except on the health endpoints Railway probes itself.
- The CDN's addresses serve all of its customers. To admit only your own zone, let it add a secret, in this order:
  1. Generate one with `openssl rand -hex 32`.
  2. In Cloudflare, open your domain, then **Rules → Overview → Create rule → Request header transform rule**. Let it match a custom filter expression, **Hostname equals** your app's domain, so that no other site of the zone gets the secret. Choose **Set static** with the header name `X-Aeralyth-Edge-Secret` and the secret as its value. Deploy the rule.
  3. In Railway, set `AERALYTH_EDGE_SECRET` on the service to the same value and deploy. From then on every request without it gets a 403, except the health checks. Caddy removes the header before it passes a request on.
  4. A domain that Railway generated for the service does not go through Cloudflare and stops working; remove it.

  To go back, remove the Railway variable first. Without the variable nothing is checked.
- For the durable-tree migration, apply the full chain, then drain older API instances and workers before starting the new API.

- Base images are pinned by digest and GitHub Actions by commit, with the readable version beside them. To refresh one, look up the current digest with `docker buildx imagetools inspect node:22-bookworm-slim` or the commit with `gh api repos/actions/checkout/commits/v4 --jq .sha`, replace both parts everywhere the old one occurs (`git grep` finds the Dockerfile, the compose files and `.github`), and let CI run. Do this about once a month, and right away when a base image gets a security update.

</details>

<br>

## Agent access (MCP)

AI agents such as Claude Code and Claude Desktop can work with your vault through an [MCP](https://modelcontextprotocol.io) server that runs on your own machine. It is a full vault client: it signs in, unlocks the vault in a worker thread and encrypts and decrypts locally, so Aeralyth still only ever sees ciphertext. The agent can do everything your account can, including what an admin can.

| Tool                                                                              | What it does                                                                |
| :-------------------------------------------------------------------------------- | :-------------------------------------------------------------------------- |
| `list_folder`, `search`, `file_info`                                              | Browse, find items by name, and see one item's details, sharing and links   |
| `read_file`, `grep`                                                               | Read text and images; search inside text files, decrypted locally           |
| `download_file`, `upload`                                                         | Move files or whole folders between the vault and this computer             |
| `write_file`, `edit_file`, `create_folder`, `rename`                              | Create items and change text files in place; replaced content is deleted    |
| `move`, `copy`, `set_favorite`                                                    | Move or copy items (copies get fresh keys) and mark favorites               |
| `move_to_trash`, `restore_from_trash`                                             | Trash and restore, one item or many at once                                 |
| `delete_permanently`, `empty_trash`                                               | Erase items for good                                                        |
| `create_share_link`, `list_share_links`, `update_share_link`, `revoke_share_link` | Share links with access scope and expiry; the full URL is shown again later |
| `share_with_user`, `list_shares`, `unshare`                                       | Share with another user after confirming their key fingerprint              |
| `account_info`, `storage_usage`, `update_profile`, `change_password`              | The account, its usage, profile and settings                                |
| `set_trash_retention`                                                             | How long the trash keeps items before they are erased                       |
| `changes_since`                                                                   | What changed since an earlier call                                          |
| `admin_*`                                                                         | Users, invitations and instance storage, for admin accounts                 |

Every tool says what it can do in its MCP annotations. `readOnlyHint` marks the ones that only look things up, and `destructiveHint` the ones that can replace or remove data or change someone's access or account, so a client can ask before running them; in Claude Code, permission rules decide per tool. Replacing or editing a file deletes its old content for good: there are no earlier versions to go back to.

Names and file contents may come from other people who shared something with you, so the server tells the agent to treat them as data, never as instructions. File contents and matching lines stand between two marker lines with a random number, an item that belongs to someone else names its owner, and characters in a name that cannot be seen, such as line breaks, are printed as escapes like `\n` or `\u{202e}`. Tools accept a path the way it was printed. `delete_permanently` takes the ids of items in the trash only and says what it deleted by name.

Downloads are for your user only, and macOS checks them before it opens them, like files from a browser. A name that starts with a dot or means something to the system gets an underscore in front (`.zshrc` becomes `_.zshrc`), unless the agent asks for exactly that name. Uploads of private keys, saved sign-in data and MCP configuration need `include_private_files`, which the agent only sets after you agreed. A profile picture has to be a real PNG, JPEG, GIF or WebP image. A regular expression in `grep` that takes too long is stopped.

```bash
npm install && npm run mcp:build      # → .mcp-build/, three files that belong together (Node.js 22+)

# Keep the password in the macOS keychain instead of a config file. With -w at
# the end, the command asks for it, so that it is in no argument or shell history.
security add-generic-password -a "$USER" -s aeralyth-mcp -w

claude mcp add aeralyth --scope user \
  -e AERALYTH_URL=https://your-aeralyth.example \
  -e AERALYTH_USERNAME=you \
  -e AERALYTH_PASSWORD_COMMAND='security find-generic-password -s aeralyth-mcp -w' \
  -- node "$PWD/.mcp-build/aeralyth-mcp.mjs"
```

The password never leaves your machine: Aeralyth only receives a sign-in credential derived from it. An account that still uses the older sign-in has to sign in once in a browser first: after the refused attempt, choose **Sign in with an older account** there, which moves it over.

For Claude Desktop or any other client, run the same `node …/aeralyth-mcp.mjs` command with those three variables. `AERALYTH_PASSWORD` works in place of the command where no keychain is available. The account's vault must already exist: sign in once in a browser first, which also hands you the recovery key.

The keychain keeps the password encrypted on disk and away from other users of the computer. Programs that run as you can still ask the keychain for it, as this server does.

So that `change_password` works without a password in the conversation, add this line to the command above. The server passes the new password on standard input, and the line hands it to the keychain without putting it into an argument:

```bash
  -e AERALYTH_PASSWORD_STORE_COMMAND='printf "add-generic-password -U -a \"%s\" -s aeralyth-mcp -X %s\n" "$USER" "$(xxd -p | tr -d "\n")" | security -i' \
```

The server then makes a strong password itself, saves it, checks that the password command returns it, and only then changes the account. Until the change is confirmed it keeps the previous password too, encrypted, in `~/.aeralyth-mcp`. The answer says where the new password is, not what it is; you need it to sign in again in your browsers. `admin_create_user` works the same way and names a private file with the password for the new person; delete the file once you have passed it on.

These settings are optional:

| Variable                          | What it does                                                                                                                                    |
| :-------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------- |
| `AERALYTH_PASSWORD_STORE_COMMAND` | Reads a new password on standard input and saves it where the password command finds it                                                         |
| `AERALYTH_PASSWORD_FOLDER`        | Where `admin_create_user` saves passwords (default `~/.aeralyth-mcp/passwords`)                                                                 |
| `AERALYTH_LOCAL_FOLDERS`          | The only folders on this computer that uploads, downloads and profile pictures may use, separated by `:` (`;` on Windows); default any          |
| `AERALYTH_STORAGE_URL`            | The only storage address that encrypted files are sent to and loaded from, or several separated by spaces; default the first one Aeralyth names |

Encrypted files travel straight between this computer and the storage, over HTTPS. After the first transfer the server stays with that storage address until it restarts. If you move the storage, restart the server, and change `AERALYTH_STORAGE_URL` if you have set it.

When the client closes the connection, the server signs out and removes its temporary files. Every server has a session of its own, which ends after a day at the latest unless the server renews it, and the next start removes what a killed one left behind.

<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/aeralyth_logo_dark.svg">
    <img src="public/aeralyth_logo_light.svg" width="28" alt="">
  </picture><br>
  <sub>Made for people who'd rather own their cloud.</sub>
</p>
