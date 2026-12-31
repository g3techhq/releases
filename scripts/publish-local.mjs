// Publishes a release from a workstation: what publish.yml does in CI.
//
//   node scripts/publish-local.mjs --app <app> --version <x.y.z> --key <app>-updater.key \
//     --file <platform>=<path> [--file ...] [--attach <path> ...] [--notes <text or @file>] \
//     [--source <repo@sha>] [--public-key <file or text>] [--name <App name>] \
//     [--repo <owner/name>] [--manifest commit|asset] [--tag <tag>] \
//     [--channel development|beta|production] [--prerelease] [--dry-run] \
//     [--page <target>=<page.zip> ... --page-abi <n> [--page-host-fingerprint <hex>] [--page-host-min <x.y.z>] [--page-only]]
//
// It signs each file with the app's key, creates the release `<app>-v<version>`
// of g3techhq/releases (or `--repo`) with `gh` as a draft, uploads the files,
// their signatures and the `--attach` extras, checks they are all there, and
// only then publishes it (never marked latest) and writes
// `apps/<app>/latest.json` here and pushes it to main, so no app is sent to a
// file that is not there yet.
//
// With `--manifest asset`, latest.json is not committed here: it is uploaded
// as an asset of the release itself, which is published as a normal release
// marked latest, so `https://github.com/<repo>/releases/latest/download/latest.json`
// serves it. The tag is then `v<version>`. This is for an app whose own
// source repository is public.
//
// `--page` adds a hosted app's over-the-air page for a platform's host
// (`android`, `ios`, `windows`, `darwin`, `linux`, or a store build's
// `android-google_play`, `ios-app_store`): its web build, zipped by
// page-archive.mjs and signed like the files, under `pages` in the manifest.
// A host installs it without asking when it was built for the same page-host
// protocol (`--page-abi`, dioxus-hosted's `pages::ABI`), the host's version is
// at least `--page-host-min`, and it is newer than the page the host serves.
// `--page-host-fingerprint` (host-fingerprint.mjs) says what the page needs
// of its host: when it matches the current page's, the new page reaches as
// far back as that one did, so most releases update older installs' pages
// too. Otherwise a full release's page reaches only its own version.
// `--page-only` publishes a page alone (release `<app>-page-v<version>`) for
// the hosts of the current release (the minimum defaults to its version),
// keeping the app's builds as they are: for a change to the page only, with
// no new host function, host route, plugin or native dependency.
//
// When it stopped halfway, run it again with the same files: a release made
// from the same --source and holding the same files (compared by SHA-256) is
// carried on with, so a draft is completed and published, or only the feed is
// written. Anything else under the tag is refused.
//
// Run it from a clean checkout of this repository on main (not needed with
// `--manifest asset`). `--dry-run` signs into a temporary folder and prints
// what it would do, creating nothing.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest } from "./release-manifest.mjs";
import { isMain } from "./is-main.mjs";
import {
  parseSecret,
  prehash,
  publicKeyText,
  signatureText,
  verifySignatureText,
} from "./release-signing.mjs";

export const REPO = "g3techhq/releases";
export const CHANNEL = "latest";
export const USAGE =
  "Usage: node scripts/publish-local.mjs --app <app> --version <x.y.z> --key <path to <app>-updater.key> " +
  "--file <platform>=<path> [--file ...] [--attach <path> ...] [--notes <text or @file>] " +
  "[--source <repo@sha>] [--public-key <file|text>] [--name <App name>] " +
  "[--repo <owner/name>] [--manifest commit|asset] [--tag <tag>] [--channel development|beta|production] [--prerelease] [--dry-run] " +
  "[--page <target>=<page.zip> ... --page-abi <n> [--page-host-fingerprint <hex>] [--page-host-min <x.y.z>] [--page-only]]";
export const MANIFEST_ASSET = `${CHANNEL}.json`;
const MANIFEST_MODES = new Set(["commit", "asset"]);
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const APP = /^[a-z0-9][a-z0-9-]*$/;
const SEMVER =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const FILE_NAME = /^[A-Za-z0-9._-]+$/;
const SOURCE = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)?@[0-9a-f]{7,40}$/;

const VALUE_OPTIONS = new Set([
  "app",
  "version",
  "key",
  "notes",
  "source",
  "public-key",
  "name",
  "repo",
  "manifest",
  "tag",
  "channel",
  "page-abi",
  "page-host-min",
  "page-host-fingerprint",
]);
const LIST_OPTIONS = new Set(["file", "attach", "page"]);
const FLAGS = new Set(["prerelease", "dry-run", "help", "page-only"]);
// A direct build's page is `<target>`; a store build's names its store, since
// a page is built for one distribution (g3-brand's page_updates).
const PAGE_TARGET = /^(android|ios|windows|darwin|linux)(-(google_play|app_store))?$/;

/** The command line as options. Throws on anything it does not know. */
export function parseArgs(argv) {
  const options = { files: [], attach: [], pages: [], prerelease: false, dryRun: false, help: false, pageOnly: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) throw new Error(`Unexpected argument ${argument}`);
    let name = argument.slice(2);
    let value;
    const equals = name.indexOf("=");
    if (equals >= 0) {
      value = name.slice(equals + 1);
      name = name.slice(0, equals);
    }
    if (FLAGS.has(name)) {
      if (value !== undefined) throw new Error(`--${name} takes no value`);
      if (name === "dry-run") options.dryRun = true;
      else if (name === "page-only") options.pageOnly = true;
      else options[name] = true;
      continue;
    }
    if (!VALUE_OPTIONS.has(name) && !LIST_OPTIONS.has(name)) {
      throw new Error(`Unknown option --${name}`);
    }
    if (value === undefined) {
      value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value`);
      index += 1;
    }
    if (name === "file") {
      const split = value.indexOf("=");
      if (split < 1 || split === value.length - 1) {
        throw new Error(`--file expects <platform>=<path>, got ${value}`);
      }
      options.files.push({ platform: value.slice(0, split), path: value.slice(split + 1) });
    } else if (name === "page") {
      const split = value.indexOf("=");
      if (split < 1 || split === value.length - 1) {
        throw new Error(`--page expects <target>=<path>, got ${value}`);
      }
      options.pages.push({ target: value.slice(0, split), path: value.slice(split + 1) });
    } else if (name === "attach") {
      options.attach.push(value);
    } else {
      if (options[name] !== undefined) throw new Error(`--${name} is given twice`);
      options[name] = value;
    }
  }
  return options;
}

/** A semantic version's parts, or undefined. */
export function parseSemver(version) {
  const match = SEMVER.exec(version);
  if (!match) return undefined;
  return {
    numbers: match.slice(1, 4).map(Number),
    pre: match[4] ? match[4].split(".") : [],
  };
}

/** Semver precedence: negative, zero or positive, as a comparator. */
export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left) throw new Error(`${a} is not a semantic version`);
  if (!right) throw new Error(`${b} is not a semantic version`);
  for (let index = 0; index < 3; index += 1) {
    const difference = left.numbers[index] - right.numbers[index];
    if (difference !== 0) return Math.sign(difference);
  }
  // A pre-release sorts before its release.
  if (left.pre.length === 0 && right.pre.length === 0) return 0;
  if (left.pre.length === 0) return 1;
  if (right.pre.length === 0) return -1;
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    const x = left.pre[index];
    const y = right.pre[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber) {
      const difference = Number(x) - Number(y);
      if (difference !== 0) return Math.sign(difference);
    } else if (xNumber !== yNumber) {
      return xNumber ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** "ad-sentinel" as "Ad Sentinel", for the release title. */
export function displayName(app) {
  return app
    .split("-")
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

/** The tag: `<app>-v<version>` in the shared repository, `v<version>` in an app's own. */
export const releaseTag = (app, version, manifest = "commit", pageOnly = false) => {
  const page = pageOnly ? "page-" : "";
  return manifest === "asset" ? `${page}v${version}` : `${app}-${page}v${version}`;
};

/** Where GitHub serves a release's assets, which latest.json points at. */
export const downloadBase = (repo, tag) => `https://github.com/${repo}/releases/download/${tag}`;

/** Where GitHub serves the latest.json asset of a repository's latest release. */
export const latestAssetUrl = (repo) =>
  `https://github.com/${repo}/releases/latest/download/${MANIFEST_ASSET}`;

/** Whether a public key file (or a source file holding one) names this key's public key. */
export function keyMatches(key, publicKeySource) {
  const line = publicKeyText(key).split("\n")[1];
  return publicKeySource.includes(line);
}

/**
 * Checks the options and works out the release, without touching the disk
 * or the network. `notesText` is --notes after reading an @file.
 */
export function planRelease(options, notesText) {
  for (const required of ["app", "version", "key"]) {
    if (!options[required]) throw new Error(`--${required} is required`);
  }
  if (!APP.test(options.app)) {
    throw new Error(`--app must be lowercase letters, digits and hyphens: ${options.app}`);
  }
  const version = options.version.replace(/^v/, "");
  if (!parseSemver(version)) throw new Error(`--version is not semver: ${options.version}`);
  if (options.pageOnly) {
    if (options.files.length > 0) throw new Error("--page-only publishes pages alone: no --file");
    if (options.pages.length === 0) throw new Error("--page-only needs at least one --page");
  } else if (options.files.length === 0) {
    throw new Error("Pass at least one --file <platform>=<path>");
  }
  let pageAbi;
  if (options.pages.length > 0) {
    pageAbi = Number(options["page-abi"]);
    if (!Number.isInteger(pageAbi) || pageAbi < 1) throw new Error("--page needs --page-abi <n>, the host's pages::ABI");
  } else if (options["page-abi"] !== undefined || options["page-host-min"] !== undefined || options["page-host-fingerprint"] !== undefined) {
    throw new Error("--page-abi, --page-host-min and --page-host-fingerprint go with --page");
  }
  if (options["page-host-min"] !== undefined && !parseSemver(options["page-host-min"])) {
    throw new Error(`--page-host-min is not semver: ${options["page-host-min"]}`);
  }
  if (options.source !== undefined && !SOURCE.test(options.source)) {
    throw new Error(`--source expects <repo>@<commit sha>, got ${options.source}`);
  }
  const repo = options.repo ?? REPO;
  if (!REPO_NAME.test(repo)) throw new Error(`--repo expects <owner>/<name>, got ${repo}`);
  const manifest = options.manifest ?? "commit";
  if (!MANIFEST_MODES.has(manifest)) {
    throw new Error(`--manifest is commit or asset, got ${options.manifest}`);
  }
  if (manifest === "asset" && options.prerelease) {
    throw new Error(
      "--prerelease cannot be used with --manifest asset: latest.json is served only by the latest release, which is never a pre-release",
    );
  }
  if (options.tag !== undefined && !TAG.test(options.tag)) {
    throw new Error(`--tag may use letters, digits, dots, hyphens and underscores: ${options.tag}`);
  }
  const channel = manifest === "asset" ? "latest" : (options.channel ?? (options.prerelease ? "development" : "production"));
  if (manifest !== "asset" && !["development", "beta", "production"].includes(channel)) {
    throw new Error("--channel must be development, beta or production");
  }
  if (channel === "production" && options.prerelease) throw new Error("Production cannot be a prerelease");
  const manifestPath = `apps/${options.app}/${channel}.json`;
  // Old installed dev builds still check latest.json. Only development mirrors
  // it, atomically with development.json; production never writes that path.
  const manifestPaths = manifest !== "asset" && channel === "development"
    ? [manifestPath, `apps/${options.app}/latest.json`] : [manifestPath];
  const names = new Set();
  const asset = (path) => {
    const name = basename(path);
    if (!FILE_NAME.test(name)) {
      throw new Error(`${name}: use only letters, digits, dots, hyphens and underscores`);
    }
    if (name.endsWith(".minisig")) throw new Error(`${name}: signatures are made here`);
    if (names.has(name)) throw new Error(`${name} is given twice`);
    names.add(name);
    return name;
  };
  const platforms = new Set();
  const files = options.files.map(({ platform, path }) => {
    if (platforms.has(platform)) throw new Error(`${platform} is listed twice`);
    platforms.add(platform);
    return { platform, path, name: asset(path) };
  });
  const attach = options.attach.map((path) => ({ path, name: asset(path) }));
  const targets = new Set();
  const pages = options.pages.map(({ target, path }) => {
    if (!PAGE_TARGET.test(target)) throw new Error(`--page ${target}: use android, ios, windows, darwin or linux, or a store build's android-google_play or ios-app_store`);
    if (targets.has(target)) throw new Error(`--page ${target} is given twice`);
    targets.add(target);
    return { target, path, name: asset(path) };
  });
  if (manifest === "asset" && names.has(MANIFEST_ASSET)) {
    throw new Error(`${MANIFEST_ASSET} is made here with --manifest asset`);
  }
  const app = options.app;
  const tag = options.tag ?? releaseTag(app, version, manifest, options.pageOnly);
  // The tag goes on the commit the release was built from when it is in the
  // same repository; otherwise on main.
  const [sourceRepo, sourceSha] = options.source?.split("@") ?? [];
  const target = sourceRepo?.toLowerCase() === repo.toLowerCase() ? sourceSha : "main";
  const notes = notesText?.trim() || undefined;
  const pageNotes = [
    notes ?? (options.pageOnly ? `${app} ${version}: page update` : `${app} ${version}`),
    options.source && `Built from ${options.source}.`,
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    app,
    version,
    tag,
    repo,
    manifest,
    target,
    source: options.source,
    title: `${options.name ?? displayName(app)} ${version}${options.pageOnly ? " (page)" : ""}`,
    baseUrl: downloadBase(repo, tag),
    channel,
    manifestPath,
    manifestPaths,
    manifestUrl:
      manifest === "asset"
        ? latestAssetUrl(repo)
        : `https://raw.githubusercontent.com/${REPO}/main/${manifestPath}`,
    commitMessage: `release(${app}): ${version}${options.pageOnly ? " page" : ""} on ${channel}`,
    files,
    attach,
    pages,
    pageAbi,
    pageHostMin: options["page-host-min"],
    pageHostFingerprint: options["page-host-fingerprint"],
    pageOnly: options.pageOnly,
    notes,
    pageNotes,
    prerelease: manifest === "asset" ? options.prerelease : channel !== "production",
  };
}

/** Refuses a version that is not newer than the one apps already have. */
export function newerRelease(left, right) {
  if (!left) return right;
  if (!right) return left;
  return compareSemver(left.version, right.version) >= 0 ? left : right;
}

export function checkNewer(version, current) {
  if (current && compareSemver(version, current.version) <= 0) {
    throw new Error(`${version} is not newer than ${current.version}, the current update feed`);
  }
  for (const [target, page] of Object.entries(current?.pages ?? {})) {
    if (compareSemver(version, page.version) <= 0) {
      throw new Error(`${version} is not newer than ${page.version}, the current ${target} page`);
    }
  }
}

/**
 * The oldest app version whose host may take this release's page for
 * `target`. `--page-host-min` decides when given. Otherwise a page whose
 * host fingerprint (host-fingerprint.mjs) matches the current page's reaches
 * as far back as that one did: the hosts in between have the same native side.
 * Without a match, a full release's page reaches only its own version and a
 * page alone only the current release's.
 */
export function pageHostMin(plan, before, current) {
  if (plan.pageHostMin) return plan.pageHostMin;
  const fingerprint = plan.pageHostFingerprint;
  if (fingerprint && before?.host_fingerprint === fingerprint && before.abi === plan.pageAbi && before.host_min) {
    return before.host_min;
  }
  return plan.pageOnly ? current.version : plan.version;
}

/**
 * The manifest's `pages` after this release: the existing ones, with each
 * page published here replacing its target's.
 */
export function releasePages(plan, signatures, existing) {
  if (plan.pages.length === 0) return existing?.pages;
  const pages = { ...(existing?.pages ?? {}) };
  for (const { target, name } of plan.pages) {
    const before = existing?.pages?.[target];
    if (plan.pageOnly && plan.pageHostFingerprint && before?.host_fingerprint && before.host_fingerprint !== plan.pageHostFingerprint) {
      throw new Error(`The ${target} host has changed since ${existing.version} (its fingerprint differs): publish a full release, not --page-only`);
    }
    const hostMin = pageHostMin(plan, before, existing);
    if (plan.pageOnly && compareSemver(hostMin, existing.version) > 0) {
      throw new Error(`--page-host-min ${hostMin} is newer than the current release ${existing.version}: no host could take it`);
    }
    pages[target] = {
      version: plan.version,
      abi: plan.pageAbi,
      host_min: hostMin,
      ...(plan.pageHostFingerprint ? { host_fingerprint: plan.pageHostFingerprint } : {}),
      url: `${plan.baseUrl}/${encodeURIComponent(name)}`,
      signature: signatures[name],
    };
  }
  return pages;
}

/** The whole manifest after this release: a full one, or the current one with new pages. */
export function nextManifest(plan, signatures, pubDate, existing) {
  if (plan.pageOnly) {
    if (!existing) throw new Error("--page-only needs a current release whose hosts take the page");
    return { ...existing, pages: releasePages(plan, signatures, existing) };
  }
  const manifest = releaseManifest(plan, signatures, pubDate, existing);
  const pages = releasePages(plan, signatures, existing);
  return pages ? { ...manifest, pages } : manifest;
}

/** latest.json for the release, from the files' signatures. */
export function releaseManifest(plan, signatures, pubDate, existing) {
  const targets = new Set(plan.files.map(file => file.platform));
  const missing = Object.keys(existing?.platforms ?? {}).filter(platform => !targets.has(platform));
  if (existing?.version !== plan.version && missing.length) {
    throw new Error(`Release would drop existing platforms: ${missing.join(", ")}. Publish all targets or split their feeds first.`);
  }
  return buildManifest({
    version: plan.version,
    notes: plan.notes,
    pubDate,
    baseUrl: plan.baseUrl,
    downloads: plan.files.map(({ platform, name }) => ({
      platform,
      fileName: name,
      signature: signatures[name],
    })),
    existing,
  });
}

/**
 * The `gh` arguments that create the draft and then publish it: never marked
 * latest when latest.json is committed, marked latest when it is an asset.
 */
export function releaseCommands(plan, notesFile, uploads) {
  const { tag, repo, target } = plan;
  const create = ["release", "create", tag, "--repo", repo, "--target", target, "--draft"];
  create.push("--latest=false", "--title", plan.title, "--notes-file", notesFile);
  if (plan.prerelease) create.push("--prerelease");
  create.push(...uploads);
  const latest = plan.manifest === "asset" ? "--latest" : "--latest=false";
  const publish = ["release", "edit", tag, "--repo", repo, "--draft=false", latest];
  return { create, publish };
}

export function run(command, args, { cwd, allowFailure = false } = {}) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.error) throw new Error(`Could not run ${command}: ${result.error.message}`);
  if (result.status !== 0 && !allowFailure) {
    throw new Error(
      `${command} ${args.join(" ")} failed:\n${(result.stderr || result.stdout).trim()}`,
    );
  }
  return result;
}

const NOT_FOUND = /not found|HTTP 404/i;

/** The release already under this tag (drafts included), or undefined. */
function existingRelease(tag, repo) {
  const release = run("gh", ["release", "view", tag, "--repo", repo, "--json", "isDraft,body,assets"], {
    allowFailure: true,
  });
  if (release.status === 0) return JSON.parse(release.stdout);
  if (!NOT_FOUND.test(release.stderr)) {
    throw new Error(`Could not check the release ${tag}: ${release.stderr.trim()}`);
  }
  const ref = run("gh", ["api", `repos/${repo}/git/ref/tags/${tag}`], { allowFailure: true });
  if (ref.status === 0) throw new Error(`Refusing to publish: the tag ${tag} exists on ${repo} without a release`);
  if (!NOT_FOUND.test(ref.stderr))
    throw new Error(`Could not check the tag ${tag}: ${ref.stderr.trim()}`);
  return undefined;
}

async function sha256(path) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return `sha256:${digest.digest("hex")}`;
}

/** The files a release holds besides the signatures made here. */
const releaseFiles = (plan) => [...plan.files, ...plan.pages, ...plan.attach];

/**
 * The names of our files a release left by an earlier run still lacks.
 * Throws unless it was built from the same commit and everything on it is
 * ours, byte for byte: `hashes` has each file's `sha256:<hex>`, as GitHub
 * lists it. Signatures carry their time, so those are checked by key instead.
 */
export function missingFiles(plan, release, hashes) {
  const refuse = (reason) => new Error(`Refusing to publish: a release ${plan.tag} exists on ${plan.repo}, ${reason}`);
  if (!plan.source || !release.body.split(/\r?\n/).includes(`Built from ${plan.source}.`)) {
    throw refuse(`not built from ${plan.source ?? "a commit named with --source"}`);
  }
  const files = releaseFiles(plan).map(({ name }) => name);
  const made = new Set([...plan.files, ...plan.pages].map(({ name }) => `${name}.minisig`));
  if (plan.manifest === "asset") made.add(MANIFEST_ASSET);
  // An upload that broke off stays listed, in another state.
  const uploaded = release.assets.filter(({ state }) => (state ?? "uploaded") === "uploaded");
  for (const { name, digest } of uploaded) {
    if (made.has(name)) continue;
    if (!files.includes(name)) throw refuse(`with a file that is not part of this one: ${name}`);
    if (!digest || digest !== hashes[name]) throw refuse(`with another ${name}`);
  }
  const present = new Set(uploaded.map(({ name }) => name));
  const missing = [...files, ...made].filter((name) => !present.has(name));
  if (!release.isDraft && missing.length > 0) throw refuse(`published without ${missing.join(", ")}`);
  return missing;
}

/** Whether the feed already offers this very release. */
export function alreadyOffered(plan, current) {
  const url = (name) => `${plan.baseUrl}/${encodeURIComponent(name)}`;
  return (plan.pageOnly || current?.version === plan.version) &&
    plan.files.every(({ platform, name }) => current?.platforms?.[platform]?.url === url(name)) &&
    plan.pages.every(({ target, name }) => current?.pages?.[target]?.url === url(name));
}

export function prepareCheckout(root, dryRun) {
  const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root }).stdout.trim();
  const dirty = run("git", ["status", "--porcelain"], { cwd: root }).stdout.trim();
  const problems = [];
  if (branch !== "main") problems.push(`the checkout is on ${branch}, not main`);
  if (dirty) problems.push(`the checkout has changes:\n${dirty}`);
  if (problems.length > 0) {
    if (!dryRun) throw new Error(`${root}: ${problems.join("; ")}`);
    for (const problem of problems) console.warn(`warning: ${problem} (a real run refuses)`);
  }
  run("git", ["fetch", "--quiet", "origin", "main"], { cwd: root });
  if (!dryRun) run("git", ["pull", "--rebase", "--quiet", "origin", "main"], { cwd: root });
}

export function currentRelease(root, manifestPath) {
  const shown = run("git", ["show", `origin/main:${manifestPath}`], {
    cwd: root,
    allowFailure: true,
  });
  return shown.status === 0 ? JSON.parse(shown.stdout) : undefined;
}

/**
 * A release file served over HTTPS (anonymously, following redirects), or
 * undefined when there is none yet (404).
 */
export async function fetchRelease(url) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: { accept: "application/json" },
  });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Could not read ${url}: HTTP ${response.status}`);
  return JSON.parse(await response.text());
}

export function pushManifest(root, plan) {
  const paths = plan.manifestPaths ?? [plan.manifestPath];
  run("git", ["add", ...paths], { cwd: root });
  run("git", ["commit", "--quiet", "-m", plan.commitMessage, "--", ...paths], {
    cwd: root,
  });
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    // Apps publish into one branch, so another may have pushed meanwhile.
    const pulled = run("git", ["pull", "--rebase", "--quiet", "origin", "main"], {
      cwd: root,
      allowFailure: true,
    });
    if (pulled.status === 0) {
      const pushed = run("git", ["push", "--quiet", "origin", "HEAD:main"], {
        cwd: root,
        allowFailure: true,
      });
      if (pushed.status === 0) return;
    }
    if (attempt < 5) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 5000);
  }
  throw new Error(
    `Committed ${plan.manifestPath} but could not push it after five attempts; run the same command again`,
  );
}

export function assertProductionCertificate(output) {
  if (!/Signer #\d+ certificate SHA-256 digest: [a-f0-9]+/i.test(output)) throw new Error("APK signing identity was not verified");
  if (/certificate DN:.*CN=Android Debug/i.test(output)) throw new Error("Debug-signed APKs cannot be published to a production feed");
}

export function verifyProductionApk(file) {
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Android/Sdk") : undefined);
  if (!sdk) throw new Error("Production APK verification requires the Android SDK");
  const tools = readdirSync(join(sdk, "build-tools")).filter(name => /^\d+\.\d+\.\d+$/.test(name)).sort(compareSemver).at(-1);
  if (!tools) throw new Error("No Android APK signing verifier installed");
  const javaHome = [process.env.JAVA_HOME, "C:/Program Files/Android/Android Studio/jbr", "C:/Program Files/Android/Android Studio1/jbr"].find(home => home && existsSync(join(home, "lib/jvm.cfg")));
  const java = javaHome ? join(javaHome, process.platform === "win32" ? "bin/java.exe" : "bin/java") : "java";
  const result = spawnSync(java, ["-jar", join(sdk, "build-tools", tools, "lib/apksigner.jar"), "verify", "--print-certs", file], {encoding:"utf8"});
  if (result.status !== 0) throw new Error("Production APK platform-signature verification failed");
  assertProductionCertificate(result.stdout);
}

// A normal latest release can be an independent app's development asset feed.
// Production signing policy belongs to the explicit production channel.
export function verifyReleaseApks(plan, verifyApk = verifyProductionApk) {
  if (plan.channel !== "production") return;
  for (const file of [...plan.files, ...plan.attach]) {
    if (file.path.toLowerCase().endsWith(".apk")) verifyApk(file.path);
  }
}

const hasFile = (plan, path) => releaseFiles(plan).some((file) => file.path === path);

/** Creates or completes the draft, checks that every file is on it, and only then publishes it. */
function publishDraft(plan, upload, publish, uploads) {
  try {
    run("gh", upload);
    const view = run("gh", ["release", "view", plan.tag, "--repo", plan.repo, "--json", "assets"]);
    const uploaded = new Set(JSON.parse(view.stdout).assets.map(({ name }) => name));
    const missing = uploads.map((path) => basename(path)).filter((name) => !uploaded.has(name));
    if (missing.length > 0) throw new Error(`The draft is missing ${missing.join(", ")}`);
    run("gh", publish);
  } catch (error) {
    throw new Error(
      `${error.message}
${plan.tag} is not published, and the feed is unchanged. Run the same command again with the same files to carry on.`,
    );
  }
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const notesText = options.notes?.startsWith("@")
    ? readFileSync(options.notes.slice(1), "utf8")
    : options.notes;
  const plan = planRelease(options, notesText);
  for (const { path } of [...plan.files, ...plan.pages, ...plan.attach]) {
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`No file ${path}`);
  }
  verifyReleaseApks(plan);
  const key = parseSecret(readFileSync(options.key, "utf8"));
  if (options["public-key"] !== undefined) {
    const given = options["public-key"];
    const source = existsSync(given) ? readFileSync(given, "utf8") : given;
    // An app refuses every file signed by another key.
    if (!keyMatches(key, source)) throw new Error(`${options.key} does not belong to --public-key`);
  }

  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const asset = plan.manifest === "asset";
  // With the manifest an asset, this checkout is not written to.
  if (!asset) prepareCheckout(root, options.dryRun);
  const current = asset
    ? await fetchRelease(plan.manifestUrl)
    : newerRelease(currentRelease(root, plan.manifestPath), plan.channel === "development" ? currentRelease(root, `apps/${plan.app}/latest.json`) : undefined);
  const release = existingRelease(plan.tag, plan.repo);
  let missing;
  if (release) {
    const hashes = {};
    for (const { name, path } of releaseFiles(plan)) hashes[name] = await sha256(path);
    missing = missingFiles(plan, release, hashes);
    if (!release.isDraft && alreadyOffered(plan, current)) {
      console.log(`${plan.tag} is published with these files and in the feed. Nothing to do.`);
      return;
    }
    console.log(`Carrying on with the ${release.isDraft ? "draft" : "published release"} ${plan.tag}: same commit, same files.`);
  }
  checkNewer(plan.version, current);

  const work = mkdtempSync(join(tmpdir(), "g3-publish-"));
  try {
    const signatures = {};
    const uploads = [];
    for (const file of [...plan.files, ...plan.pages]) {
      const digest = await prehash(file.path);
      // A published release keeps its signatures, and the feed repeats them.
      const text = release && !release.isDraft
        ? run("gh", ["release", "download", plan.tag, "--repo", plan.repo, "--pattern", `${file.name}.minisig`, "--output", "-"]).stdout
        : signatureText(key, digest, file.name);
      if (!verifySignatureText(publicKeyText(key), digest, text)) {
        throw new Error(`The signature of ${file.name} does not verify`);
      }
      const signaturePath = join(work, `${file.name}.minisig`);
      writeFileSync(signaturePath, text);
      signatures[file.name] = text;
      uploads.push(file.path, signaturePath);
      console.log(`${release && !release.isDraft ? "Verified" : "Signed"} ${file.path}`);
    }
    uploads.push(...plan.attach.map(({ path }) => path));
    const notesFile = join(work, "notes.md");
    writeFileSync(
      notesFile,
      `${plan.pageNotes}
`,
    );
    const pubDate = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const manifest = nextManifest(plan, signatures, pubDate, current);
    const manifestText = `${JSON.stringify(manifest, null, 2)}
`;
    if (asset) {
      const manifestFile = join(work, MANIFEST_ASSET);
      writeFileSync(manifestFile, manifestText);
      uploads.push(manifestFile);
    }
    const { create, publish } = releaseCommands(plan, notesFile, uploads);
    // A draft gets what it lacks, and this run's signatures (and manifest) for all of it.
    const complete = ["release", "upload", plan.tag, "--repo", plan.repo, "--clobber",
      ...uploads.filter((path) => !hasFile(plan, path) || missing?.includes(basename(path)))];

    if (options.dryRun) {
      console.log(`
Dry run: nothing was created. A real run would:`);
      if (!release) console.log(`  gh ${create.join(" ")}`);
      else if (release.isDraft) console.log(`  gh ${complete.join(" ")}`);
      if (!release || release.isDraft) {
        console.log(`  check every file is on the draft`);
        console.log(`  gh ${publish.join(" ")}`);
      }
      if (asset) {
        console.log(`  serve ${plan.manifestUrl}:
${manifestText}`);
      } else {
        console.log(`  write ${plan.manifestPath}:
${manifestText}`);
        console.log(`  git commit -m "${plan.commitMessage}" and push to origin main`);
      }
      return;
    }

    if (!release || release.isDraft) publishDraft(plan, release ? complete : create, publish, uploads);
    console.log(`Published https://github.com/${plan.repo}/releases/tag/${plan.tag}`);

    if (asset) {
      // GitHub takes a few seconds to move releases/latest to a new release.
      let served;
      for (let attempt = 1; attempt <= 6 && served?.version !== plan.version; attempt += 1) {
        if (attempt > 1) await new Promise((done) => setTimeout(done, 5000));
        served = await fetchRelease(plan.manifestUrl).catch(() => undefined);
      }
      if (served?.version === plan.version)
        console.log(`${plan.manifestUrl} serves ${plan.version}`);
      else
        console.warn(`warning: ${plan.manifestUrl} does not serve ${plan.version} yet; check it`);
      return;
    }
    for (const manifestPath of plan.manifestPaths) {
      mkdirSync(dirname(join(root, manifestPath)), { recursive: true });
      writeFileSync(join(root, manifestPath), manifestText);
    }
    pushManifest(root, plan);
    const pageTargets = plan.pages.map(({ target }) => `${target} page`);
    console.log(`Pushed ${plan.manifestPath}: ${[...(plan.pageOnly ? [] : Object.keys(manifest.platforms)), ...pageTargets].join(", ")}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    if (process.argv.length <= 2) console.error(USAGE);
    process.exit(1);
  });
}
