// Publishing from a workstation: the parts that touch neither the disk nor
// GitHub.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  alreadyOffered,
  missingFiles,
  checkNewer,
  assertProductionCertificate,
  verifyReleaseApks,
  compareSemver,
  displayName,
  keyMatches,
  latestAssetUrl,
  nextManifest,
  parseArgs,
  planRelease,
  newerRelease,
  releaseCommands,
  releaseManifest,
} from "../scripts/publish-local.mjs";
import { generateKey, publicKeyText } from "../scripts/release-signing.mjs";

const SIGNATURE = "untrusted comment: signature\nRUQ...\ntrusted comment: t\nAAA=\n";
const BASE = "https://github.com/g3techhq/releases/releases/download/ad-sentinel-v1.2.0";

const args = (...extra) => [
  "--app",
  "ad-sentinel",
  "--version",
  "1.2.0",
  "--key",
  "/keys/ad-sentinel-updater.key",
  "--file",
  "android=dist/AdSentinel_1.2.0.apk",
  ...extra,
];

test("the command line reads repeated files, extras and flags", () => {
  const options = parseArgs(
    args(
      "--file=windows-x86_64-nsis=C:\\dist\\AdSentinel_1.2.0_x64-setup.zip",
      "--attach",
      "dist/AdSentinel_1.2.0_x64-setup.exe",
      "--notes",
      "@notes.md",
      "--source",
      "Gateway3B/ad-sentinel@0123abcd",
      "--prerelease",
      "--dry-run",
    ),
  );
  assert.equal(options.app, "ad-sentinel");
  assert.equal(options.key, "/keys/ad-sentinel-updater.key");
  assert.deepEqual(options.files, [
    { platform: "android", path: "dist/AdSentinel_1.2.0.apk" },
    { platform: "windows-x86_64-nsis", path: "C:\\dist\\AdSentinel_1.2.0_x64-setup.zip" },
  ]);
  assert.deepEqual(options.attach, ["dist/AdSentinel_1.2.0_x64-setup.exe"]);
  assert.equal(options.notes, "@notes.md");
  assert.equal(options.prerelease, true);
  assert.equal(options.dryRun, true);
  assert.equal(parseArgs(args()).dryRun, false);
});

test("the command line refuses what it does not know", () => {
  assert.throws(() => parseArgs(["--unknown", "beta"]), /Unknown option --unknown/);
  assert.throws(() => parseArgs(["ad-sentinel"]), /Unexpected argument/);
  assert.throws(() => parseArgs(["--app"]), /needs a value/);
  assert.throws(() => parseArgs(["--app", "--dry-run"]), /needs a value/);
  assert.throws(() => parseArgs(["--file", "dist/a.apk"]), /<platform>=<path>/);
  assert.throws(() => parseArgs(["--app", "a", "--app", "b"]), /twice/);
  assert.throws(() => parseArgs(["--dry-run=yes"]), /takes no value/);
});

test("a release is planned under its tag, with the download URLs latest.json names", () => {
  const plan = planRelease(
    parseArgs(args("--attach", "dist/Setup.exe", "--source", "Gateway3B/ad-sentinel@0123abcd")),
    "Faster startup.\n",
  );
  assert.equal(plan.tag, "ad-sentinel-v1.2.0");
  assert.equal(plan.title, "Ad Sentinel 1.2.0");
  assert.equal(plan.baseUrl, BASE);
  assert.equal(plan.manifestPath, "apps/ad-sentinel/production.json");
  assert.equal(plan.commitMessage, "release(ad-sentinel): 1.2.0 on production");
  assert.equal(plan.notes, "Faster startup.");
  assert.equal(plan.pageNotes, "Faster startup.\n\nBuilt from Gateway3B/ad-sentinel@0123abcd.");
  assert.deepEqual(
    plan.files.map(({ name }) => name),
    ["AdSentinel_1.2.0.apk"],
  );
  assert.deepEqual(
    plan.attach.map(({ name }) => name),
    ["Setup.exe"],
  );

  const manifest = releaseManifest(
    plan,
    { "AdSentinel_1.2.0.apk": SIGNATURE },
    "2026-11-11T12:00:00Z",
    { version: "1.1.0", platforms: { android: { url: "old", signature: SIGNATURE } } },
  );
  assert.deepEqual(manifest, {
    version: "1.2.0",
    notes: "Faster startup.",
    pub_date: "2026-11-11T12:00:00Z",
    platforms: { android: { url: `${BASE}/AdSentinel_1.2.0.apk`, signature: SIGNATURE } },
  });

  const bare = planRelease(parseArgs(args("--name", "AdSentinel")));
  assert.equal(bare.title, "AdSentinel 1.2.0");
  assert.equal(bare.pageNotes, "ad-sentinel 1.2.0");
  assert.equal(bare.notes, undefined);
});

test("a v before the version is dropped", () => {
  const options = parseArgs([
    "--app",
    "skicut",
    "--version",
    "v0.3.0",
    "--key",
    "k",
    "--file",
    "windows=a.zip",
  ]);
  assert.equal(planRelease(options).version, "0.3.0");
});

test("a plan the workflow would refuse is refused here", () => {
  const plan = (...extra) => planRelease(parseArgs(args(...extra)));
  assert.throws(() => planRelease(parseArgs(["--app", "x", "--version", "1.0.0"])), /--key/);
  assert.throws(() => planRelease(parseArgs(args().slice(0, 6))), /at least one --file/);
  assert.throws(
    () => planRelease({ ...parseArgs(args()), app: "Ad_Sentinel" }),
    /lowercase letters/,
  );
  assert.throws(() => planRelease({ ...parseArgs(args()), version: "1.2" }), /not semver/);
  assert.throws(() => plan("--file", "windows=dist/Ad Sentinel.zip"), /only letters/);
  assert.throws(() => plan("--attach", "dist/Setup (1).exe"), /only letters/);
  assert.throws(() => plan("--file", "android=other/AdSentinel_1.2.0.apk"), /listed twice/);
  assert.throws(() => plan("--file", "windows=other/AdSentinel_1.2.0.apk"), /given twice/);
  assert.throws(() => plan("--attach", "dist/a.apk.minisig"), /signatures are made here/);
  assert.throws(() => plan("--source", "main"), /--source/);
});

test("only a newer version replaces latest.json", () => {
  assert.doesNotThrow(() => checkNewer("1.2.0", undefined));
  assert.doesNotThrow(() => checkNewer("1.2.0", { version: "1.1.9" }));
  assert.throws(() => checkNewer("1.2.0", { version: "1.2.0" }), /not newer than 1\.2\.0/);
  assert.throws(() => checkNewer("1.2.0", { version: "1.10.0" }), /not newer/);
  assert.throws(() => checkNewer("1.2.0-beta.1", { version: "1.2.0" }), /not newer/);
  const ordered = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
    "1.0.1",
    "1.10.0",
    "2.0.0",
  ];
  for (let index = 1; index < ordered.length; index += 1) {
    assert.equal(compareSemver(ordered[index - 1], ordered[index]), -1, ordered[index]);
    assert.equal(compareSemver(ordered[index], ordered[index - 1]), 1, ordered[index]);
  }
  assert.equal(compareSemver("1.0.0+build.1", "1.0.0"), 0);
});

test("the key is checked against the app's public key, in a .pub or a source file", () => {
  const key = generateKey();
  const pub = publicKeyText(key);
  assert.ok(keyMatches(key, pub));
  const source = `pub const UPDATER_PUBLIC_KEY: &str = "${pub.split("\n")[1]}";\n`;
  assert.ok(keyMatches(key, source));
  assert.ok(!keyMatches(generateKey(), pub));
});

test("the release is a draft until published, never marked latest", () => {
  const plan = planRelease(parseArgs(args("--prerelease")));
  const { create, publish } = releaseCommands(plan, "notes.md", ["a.apk", "a.apk.minisig"]);
  assert.deepEqual(create, [
    "release",
    "create",
    "ad-sentinel-v1.2.0",
    "--repo",
    "g3techhq/releases",
    "--target",
    "main",
    "--draft",
    "--latest=false",
    "--title",
    "Ad Sentinel 1.2.0",
    "--notes-file",
    "notes.md",
    "--prerelease",
    "a.apk",
    "a.apk.minisig",
  ]);
  assert.deepEqual(publish, [
    "release",
    "edit",
    "ad-sentinel-v1.2.0",
    "--repo",
    "g3techhq/releases",
    "--draft=false",
    "--latest=false",
  ]);
  assert.equal(displayName("greenside-partee"), "Greenside Partee");
});

test("--repo and --manifest asset publish into an app's own repository", () => {
  const plan = planRelease(
    parseArgs(
      args(
        "--repo",
        "Gateway3B/ad-sentinel",
        "--manifest",
        "asset",
        "--source",
        "Gateway3B/ad-sentinel@0123abcd",
      ),
    ),
  );
  assert.equal(plan.repo, "Gateway3B/ad-sentinel");
  assert.equal(plan.tag, "v1.2.0");
  assert.equal(plan.target, "0123abcd");
  assert.equal(plan.baseUrl, "https://github.com/Gateway3B/ad-sentinel/releases/download/v1.2.0");
  assert.equal(plan.manifestUrl, latestAssetUrl("Gateway3B/ad-sentinel"));
  assert.equal(
    latestAssetUrl("Gateway3B/ad-sentinel"),
    "https://github.com/Gateway3B/ad-sentinel/releases/latest/download/latest.json",
  );
  const manifest = releaseManifest(plan, { "AdSentinel_1.2.0.apk": SIGNATURE }, "t", undefined);
  assert.equal(
    manifest.platforms.android.url,
    "https://github.com/Gateway3B/ad-sentinel/releases/download/v1.2.0/AdSentinel_1.2.0.apk",
  );

  const { create, publish } = releaseCommands(plan, "notes.md", ["a.apk", "latest.json"]);
  assert.deepEqual(create.slice(0, 8), [
    "release",
    "create",
    "v1.2.0",
    "--repo",
    "Gateway3B/ad-sentinel",
    "--target",
    "0123abcd",
    "--draft",
  ]);
  assert.ok(!create.includes("--prerelease"));
  assert.deepEqual(publish, [
    "release",
    "edit",
    "v1.2.0",
    "--repo",
    "Gateway3B/ad-sentinel",
    "--draft=false",
    "--latest",
  ]);

  const tagged = planRelease(parseArgs(args("--manifest", "asset", "--tag", "release-1.2.0")));
  assert.equal(tagged.tag, "release-1.2.0");
  assert.equal(tagged.repo, "g3techhq/releases");
  assert.equal(tagged.target, "main");
  const commit = planRelease(parseArgs(args("--repo", "Gateway3B/ad-sentinel")));
  assert.equal(commit.tag, "ad-sentinel-v1.2.0");
  assert.equal(commit.manifest, "commit");
});

test("asset mode refuses a pre-release and a file named latest.json", () => {
  const plan = (...extra) => planRelease(parseArgs(args(...extra)));
  assert.throws(() => plan("--manifest", "asset", "--prerelease"), /--prerelease cannot/);
  assert.throws(() => plan("--manifest", "asset", "--attach", "dist/latest.json"), /made here/);
  assert.doesNotThrow(() => plan("--attach", "dist/latest.json"));
  assert.throws(() => plan("--manifest", "store"), /commit or asset/);
  assert.throws(() => plan("--repo", "releases"), /<owner>\/<name>/);
  assert.throws(() => plan("--tag", "v1.2.0 beta"), /--tag/);
});


test("development bridges installed clients without touching stable or beta feeds", () => {
  const dev = planRelease(parseArgs(args("--prerelease")));
  assert.equal(dev.channel, "development");
  assert.deepEqual(dev.manifestPaths, ["apps/ad-sentinel/development.json", "apps/ad-sentinel/latest.json"]);
  const beta = planRelease(parseArgs(args("--channel", "beta")));
  assert.equal(beta.prerelease, true);
  assert.deepEqual(beta.manifestPaths, ["apps/ad-sentinel/beta.json"]);
  const stable = planRelease(parseArgs(args("--channel", "production")));
  assert.equal(stable.prerelease, false);
  assert.deepEqual(stable.manifestPaths, ["apps/ad-sentinel/production.json"]);
  assert.throws(() => planRelease(parseArgs(args("--channel", "production", "--prerelease"))), /Production/);
  assert.throws(() => planRelease(parseArgs(args("--channel", "latest"))), /channel/);
});


test("a newer Android-only release cannot silently drop the Windows feed", () => {
  const plan = planRelease(parseArgs(args("--prerelease")));
  assert.throws(() => releaseManifest(plan, { "AdSentinel_1.2.0.apk": SIGNATURE }, "now", {
    version: "1.1.0", platforms: { android: {}, "windows-x86_64-nsis": {} }
  }), /drop existing platforms/);
});


test("the legacy bridge cannot regress if an older publisher advanced latest.json", () => {
  assert.equal(newerRelease({version:"1.0.0"}, {version:"1.1.0"}).version, "1.1.0");
  assert.equal(newerRelease(undefined, {version:"1.1.0"}).version, "1.1.0");
  assert.equal(newerRelease({version:"1.1.0"}, undefined).version, "1.1.0");
});


test("production rejects a debug APK certificate or missing verification", () => {
  assert.throws(() => assertProductionCertificate(""), /not verified/);
  assert.throws(() => assertProductionCertificate("Signer #1 certificate SHA-256 digest: abcdef\nSigner #1 certificate DN: CN=Android Debug,O=Android,C=US"), /Debug-signed/);
  assert.doesNotThrow(() => assertProductionCertificate("Signer #1 certificate SHA-256 digest: abcdef\nSigner #1 certificate DN: CN=Release"));
});

test("production verifies APKs while an independent latest asset release allows development signing", () => {
  const production = planRelease(parseArgs(args("--channel", "production", "--attach", "dist/TV.apk")));
  const verified = [];
  verifyReleaseApks(production, path => verified.push(path));
  assert.deepEqual(verified, ["dist/AdSentinel_1.2.0.apk", "dist/TV.apk"]);

  const tawny = planRelease({ ...parseArgs(args("--manifest", "asset", "--repo", "Gateway3B/tawny")), app: "tawny" });
  assert.equal(tawny.channel, "latest");
  assert.equal(tawny.prerelease, false);
  for (const plan of [tawny, planRelease(parseArgs(args("--prerelease"))), planRelease(parseArgs(args("--channel", "beta")))]) {
    verifyReleaseApks(plan, () => assert.fail("Development APK sent through production certificate verification"));
  }
});
test("a full release lists its page for hosts of its own version", () => {
  const plan = planRelease(
    parseArgs(args("--page", "android=dist/ad-sentinel-1.2.0-page-android.zip", "--page-abi", "1")),
  );
  const existing = {
    version: "1.1.0",
    platforms: { android: { url: "old", signature: SIGNATURE } },
    pages: { windows: { version: "1.1.0", abi: 1, host_min: "1.1.0", url: "w", signature: SIGNATURE } },
  };
  const signatures = { "AdSentinel_1.2.0.apk": SIGNATURE, "ad-sentinel-1.2.0-page-android.zip": SIGNATURE };
  const manifest = nextManifest(plan, signatures, "2026-12-12T00:00:00Z", existing);
  assert.equal(manifest.version, "1.2.0");
  assert.deepEqual(manifest.pages.android, {
    version: "1.2.0",
    abi: 1,
    host_min: "1.2.0",
    url: `${BASE}/ad-sentinel-1.2.0-page-android.zip`,
    signature: SIGNATURE,
  });
  assert.equal(manifest.pages.windows.version, "1.1.0");
  assert.throws(() => planRelease(parseArgs(args("--page", "android=p.zip"))), /--page-abi/);
  assert.throws(() => planRelease(parseArgs(args("--page", "phone=p.zip", "--page-abi", "1"))), /android, ios/);
  assert.throws(() => planRelease(parseArgs(args("--page", "android-amazon=p.zip", "--page-abi", "1"))), /android, ios/);
  assert.equal(planRelease(parseArgs(args("--page", "android-google_play=p.zip", "--page-abi", "1"))).pages[0].target, "android-google_play");
});

test("a page alone keeps the app's builds and goes to the current release's hosts", () => {
  const options = parseArgs([
    "--app", "ad-sentinel", "--version", "1.2.1", "--key", "k",
    "--page", "android=dist/page.zip", "--page-abi", "1", "--page-only", "--prerelease",
  ]);
  const plan = planRelease(options);
  assert.equal(plan.tag, "ad-sentinel-page-v1.2.1");
  const existing = { version: "1.2.0", pub_date: "x", platforms: { android: { url: "apk", signature: SIGNATURE } } };
  const manifest = nextManifest(plan, { "page.zip": SIGNATURE }, "now", existing);
  assert.equal(manifest.version, "1.2.0");
  assert.deepEqual(manifest.platforms, existing.platforms);
  assert.equal(manifest.pages.android.version, "1.2.1");
  assert.equal(manifest.pages.android.host_min, "1.2.0");
  assert.throws(() => nextManifest(plan, {}, "now", undefined), /current release/);
  // The next release, of either kind, must be newer than the page.
  assert.throws(() => checkNewer("1.2.1", manifest), /current android page/);
  checkNewer("1.2.2", manifest);
  assert.throws(() => planRelease(parseArgs([...args(), "--page", "android=p.zip", "--page-abi", "1", "--page-only"])), /no --file/);
});

test("a page reaches back as far as the hosts with the same fingerprint", () => {
  const full = (version, fingerprint) =>
    planRelease(
      parseArgs([
        "--app", "ad-sentinel", "--version", version, "--key", "k",
        "--file", `android=dist/a-${version}.apk`,
        "--page", `android=dist/p-${version}.zip`, "--page-abi", "1",
        ...(fingerprint ? ["--page-host-fingerprint", fingerprint] : []),
      ]),
    );
  const sign = (plan) => Object.fromEntries([...plan.files, ...plan.pages].map(({ name }) => [name, SIGNATURE]));
  const first = full("1.0.0", "aaa");
  let feed = nextManifest(first, sign(first), "t", undefined);
  assert.equal(feed.pages.android.host_min, "1.0.0");
  assert.equal(feed.pages.android.host_fingerprint, "aaa");
  // Same native side: 1.1.0's page goes to 1.0.0's hosts too, and on.
  const second = full("1.1.0", "aaa");
  feed = nextManifest(second, sign(second), "t", feed);
  assert.equal(feed.pages.android.host_min, "1.0.0");
  const third = full("1.2.0", "aaa");
  feed = nextManifest(third, sign(third), "t", feed);
  assert.equal(feed.pages.android.host_min, "1.0.0");
  // A changed host starts again at its own version.
  const fourth = full("1.3.0", "bbb");
  feed = nextManifest(fourth, sign(fourth), "t", feed);
  assert.equal(feed.pages.android.host_min, "1.3.0");
  // No fingerprint: its own version, as before.
  const fifth = full("1.4.0");
  feed = nextManifest(fifth, sign(fifth), "t", feed);
  assert.equal(feed.pages.android.host_min, "1.4.0");
});

test("a page alone is refused for a host that has changed", () => {
  const existing = {
    version: "1.2.0", platforms: {},
    pages: { android: { version: "1.2.0", abi: 1, host_min: "1.0.0", host_fingerprint: "aaa", url: "u", signature: SIGNATURE } },
  };
  const page = (fingerprint) =>
    planRelease(
      parseArgs([
        "--app", "ad-sentinel", "--version", "1.2.1", "--key", "k", "--page-only",
        "--page", "android=dist/p.zip", "--page-abi", "1", "--page-host-fingerprint", fingerprint,
      ]),
    );
  assert.equal(nextManifest(page("aaa"), { "p.zip": SIGNATURE }, "t", existing).pages.android.host_min, "1.0.0");
  assert.throws(() => nextManifest(page("bbb"), { "p.zip": SIGNATURE }, "t", existing), /full release/);
});

test("a release that stopped halfway is carried on with only when it holds the same files", () => {
  const plan = planRelease(parseArgs([
    "--app", "tally", "--version", "1.2.3", "--key", "k", "--source", "g3techhq/tally@abcdef1", "--channel", "development",
    "--file", "windows-x86_64-nsis=out/tally.zip", "--page", "windows=out/page.zip", "--page-abi", "1", "--attach", "out/info.json",
  ]));
  const hashes = { "tally.zip": "sha256:1", "page.zip": "sha256:2", "info.json": "sha256:3" };
  const asset = (name, digest) => ({ name, digest, state: "uploaded" });
  const all = [asset("tally.zip", "sha256:1"), asset("tally.zip.minisig", "sha256:x"), asset("page.zip", "sha256:2"), asset("page.zip.minisig", "sha256:y"), asset("info.json", "sha256:3")];
  const release = (changes = {}) => ({ isDraft: true, body: plan.pageNotes, assets: all, ...changes });

  assert.deepEqual(missingFiles(plan, release(), hashes), []);
  assert.deepEqual(missingFiles(plan, release({ assets: [{ ...all[0], state: "starter" }, ...all.slice(1)] }), hashes), ["tally.zip"]);
  assert.throws(() => missingFiles(plan, release({ isDraft: false, assets: all.slice(1) }), hashes), /published without tally\.zip/);
  assert.throws(() => missingFiles(plan, release(), { ...hashes, "tally.zip": "sha256:9" }), /with another tally\.zip/);
  assert.throws(() => missingFiles(plan, release({ assets: [asset("tally.zip", null)] }), hashes), /with another tally\.zip/);
  assert.throws(() => missingFiles(plan, release({ assets: [...all, asset("other.apk", "sha256:4")] }), hashes), /not part of this one: other\.apk/);
  assert.throws(() => missingFiles(plan, release({ body: "Built from g3techhq/tally@abcdef12." }), hashes), /not built from/);

  const feed = { version: "1.2.3", platforms: { "windows-x86_64-nsis": { url: `${plan.baseUrl}/tally.zip` } }, pages: { windows: { url: `${plan.baseUrl}/page.zip` } } };
  assert.equal(alreadyOffered(plan, feed), true);
  assert.equal(alreadyOffered(plan, { ...feed, pages: {} }), false);
  assert.equal(alreadyOffered(plan, undefined), false);
});
