// Prints a fingerprint of a hosted app's native side: what its page can
// depend on in the host. Two releases with the same fingerprint have hosts a
// page from either can run, so a release's page can go over the air to the
// installs of earlier releases (publish-local.mjs --page-host-fingerprint).
//
//   node scripts/host-fingerprint.mjs <app crate directory>
//
// It hashes, conservatively:
// - dioxus-hosted's page-host protocol (`pages::ABI`);
// - the full text of every app source file with host-side code (`#[host]`
//   functions, `hosted-host` code, host routes and startup values), so any
//   change there, a struct a host function takes included when it is defined
//   there, counts;
// - the app's Cargo.toml (features and dependencies);
// - the committed lockfile's revisions of the shared crates with a host side
//   (dioxus and the g3 crates the host runs).
// A change it cannot see (a type defined elsewhere that a host function takes)
// needs a full release that bumps `HOST_INTERFACE` in any host file, which
// this hashes like the rest.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { pageAbi } from "./page-abi.mjs";

const HOST_MARKERS = [
  /#\[host\]/,
  /feature\s*=\s*"hosted-host"/,
  /\bHostConfig\b/,
  /\bHostStartup\b/,
  /\bHostRoutes\b/,
];

/** Shared crates whose host side a page can reach. */
const HOST_CRATES = new Set([
  "dioxus",
  "dioxus-hosted",
  "dioxus-desktop",
  "g3-native-plugins",
  "g3-auth",
  "g3-brand",
  "g3-route-transitions",
  "g3-payments",
]);

/** Rust sources under `dir`, as sorted paths relative to it. */
function rustFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(".rs") && statSync(join(dir, name)).isFile())
    .map((name) => name.split(sep).join("/"))
    .sort();
}

/** The repository root holding `directory`. */
function gitRoot(directory) {
  const result = spawnSync("git", ["-C", directory, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`${directory} is not in a git repository`);
  return result.stdout.trim();
}

/** The committed lockfile: what a clean build resolves, never a local override. */
function committedLock(root) {
  for (const path of ["Cargo.lock", "ci/portable.Cargo.lock"]) {
    const shown = spawnSync("git", ["-C", root, "show", `HEAD:${path}`], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    if (shown.status === 0) return shown.stdout;
  }
  throw new Error(`${root} has no committed Cargo.lock`);
}

/** `name version source` for each host crate in a lockfile, sorted. */
export function hostCrates(lock) {
  return lock
    .split("[[package]]")
    .map((block) => ({
      name: /^name = "([^"]+)"/m.exec(block)?.[1],
      version: /^version = "([^"]+)"/m.exec(block)?.[1],
      source: /^source = "([^"]+)"/m.exec(block)?.[1] ?? "",
    }))
    .filter((item) => item.name && HOST_CRATES.has(item.name))
    .map((item) => `${item.name} ${item.version} ${item.source}`)
    .sort();
}

/**
 * The manifest as hashed: all of it but the package's own `version`. Every
 * release raises that line, a page-only one included, so hashing it made each
 * release's fingerprint differ from the last and `--page-only` refuse every
 * page as a changed host. Features and dependencies still count, as does a
 * `version` in any other table.
 */
export function manifestPart(text) {
  let inPackage = false;
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => {
      const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
      if (header) inPackage = header[1].trim() === "package";
      return !(inPackage && /^\s*version\s*=/.test(line));
    })
    .join("\n");
}

/** The parts that are hashed, in order: for the fingerprint and for reading it back. */
export function fingerprintParts(crateDir, env = process.env) {
  const crate = resolve(crateDir);
  const root = gitRoot(crate);
  const parts = [`abi ${pageAbi(crate, env)}`];
  const sources = join(crate, "src");
  for (const name of rustFiles(sources)) {
    const text = readFileSync(join(sources, name), "utf8").replace(/\r\n/g, "\n");
    if (HOST_MARKERS.some((marker) => marker.test(text))) {
      parts.push(`file ${relative(root, join(sources, name)).split(sep).join("/")}\n${text}`);
    }
  }
  parts.push(`manifest\n${manifestPart(readFileSync(join(crate, "Cargo.toml"), "utf8"))}`);
  parts.push(`crates\n${hostCrates(committedLock(root)).join("\n")}`);
  return parts;
}

export function hostFingerprint(crateDir, env = process.env) {
  const hash = createHash("sha256");
  for (const part of fingerprintParts(crateDir, env)) hash.update(`${part}\n\0`);
  return hash.digest("hex").slice(0, 32);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const dir = process.argv[2] ?? ".";
    if (process.argv.includes("--list")) {
      for (const part of fingerprintParts(dir)) console.log(part.split("\n")[0]);
    }
    console.log(hostFingerprint(dir));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
