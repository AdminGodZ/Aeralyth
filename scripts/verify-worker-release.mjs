import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  archiveViolations,
  currentWorkerAssets,
  restoreWorkerAssets,
} from "./worker-asset-store.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Restoring also verifies every archived file against its SHA-256 URL.
await restoreWorkerAssets(root);
const manifests = [
  "src/generated/worker-assets.ts",
  "src/generated/zip-assets.ts",
];
const supersededList = "deployment/worker-assets/superseded.json";
const required = [...manifests, supersededList];
for (const name of await readdir(resolve(root, "deployment/worker-assets"))) {
  if (name.endsWith(".gz")) required.push(`deployment/worker-assets/${name}`);
}
for (const manifest of manifests) {
  const source = await readFile(resolve(root, manifest), "utf8");
  for (const match of source.matchAll(/"\/workers\/([^"/]+)"/gu)) {
    if (!required.includes(`deployment/worker-assets/${match[1]}.gz`)) {
      required.push(`deployment/worker-assets/${match[1]}.gz`);
    }
    // Missing archives must fail even when the public build output is present.
    await readFile(resolve(root, "deployment/worker-assets", `${match[1]}.gz`));
  }
}
if (process.argv.includes("--content-only")) {
  console.log("Worker archive hashes and current release coverage verified.");
  process.exit(0);
}
for (const path of required) {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", "--", path], {
      cwd: root,
      stdio: "pipe",
    });
  } catch {
    throw new Error(
      `Commit the generated release asset before deployment: ${path}`,
    );
  }
}
const changes = execFileSync(
  "git",
  ["status", "--porcelain", "--", ...required],
  {
    cwd: root,
    encoding: "utf8",
  },
);
if (changes.trim()) {
  throw new Error(
    `Worker release assets differ from the committed release. Run npm run worker:build and commit the generated manifests and deployment/worker-assets together.\n${changes}`,
  );
}

const baseOption = process.argv.indexOf("--base");
if (baseOption > 0) {
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" });
  const release = (commit) => {
    const files = {};
    for (const line of git("ls-tree", commit, "deployment/worker-assets/")
      .trim()
      .split("\n")) {
      const [, hash, name] =
        /^\S+ blob (\S+)\t.*\/([^/]+)\.gz$/u.exec(line) ?? [];
      if (name) files[name] = hash;
    }
    const listed = git("ls-tree", "--name-only", commit, supersededList).trim();
    return {
      files,
      superseded: listed
        ? JSON.parse(git("show", `${commit}:${supersededList}`))
        : null,
    };
  };
  const base = release(git("rev-parse", process.argv[baseOption + 1]).trim());
  const head = release("HEAD");
  const violations = archiveViolations({
    base: base.files,
    baseSuperseded: base.superseded,
    head: head.files,
    headSuperseded: head.superseded,
    // The build that ran before this check wrote the manifests.
    current: await currentWorkerAssets(root),
    // The commit's own time, so that running this again later agrees.
    now: Number(git("show", "-s", "--format=%ct", "HEAD")) * 1000,
  });
  if (violations.length > 0) {
    throw new Error(
      `The archive of released workers changed:\n${violations.join("\n")}`,
    );
  }
}
console.log(
  "Committed worker assets cover the current release and retained versions.",
);
