# releases

Release files and update checks for the g3 apps. Installed apps check here
for a newer version, using g3-native-plugins' `updater`:

- **Apps distributed directly** (a sideloaded APK, a Windows installer, an ad
  hoc iOS build) download the new build from this repository's releases,
  check it against their app's signing key, and install it.
- **Apps distributed through a store** (Google Play, the App Store,
  TestFlight, the Microsoft Store) learn a new version is out and open the
  store, which installs it.

**The g3 store apps do not use this for their store builds.** Their store
updates come from g3-brand's catalog, which adds what a store app needs
beyond a link: optional prompts with snooze, required updates, and policy per
platform and channel. Use `store.json` only for an app without g3-brand, or
a store build of an app that otherwise publishes here. Today this repository
serves the g3 apps' sideloaded dev builds (Ad Sentinel, Donation Engine,
Greenside Partee, Media Mancer, Swift Circuits on Android; Keyscribe and Snow
Cut on Android and Windows; Tally on Windows).

The app's source can live anywhere, private repositories included: only the
release files are published here.

## Direct release channels

New profiled builds read `apps/<app>/development.json`, `beta.json` or
`production.json`. The daily publisher explicitly selects **development** and
marks its GitHub releases as prereleases. It updates `development.json` and the
legacy `latest.json` together for installed dev builds. Beta and production
never update the legacy development feed. Publish the prepared development
feeds before distributing clients that depend on them.

Both publishers refuse version regressions and releases that drop an existing
platform. Publish all targets together, or introduce separate target feeds
before splitting their release schedules. Production APKs must pass Android's
signature verifier and must not carry the Android Debug certificate. These
checks do not establish Play Console registration or payment-product readiness.

`node scripts/seed-development.mjs` prepares missing development feeds from the
legacy feeds without publishing them; `--live` reads the currently published
legacy feeds. Review and commit the prepared files with the channel tooling.

## What is here

```
apps/<app>/development.json  New daily direct builds
apps/<app>/beta.json         Direct beta builds, when published
apps/<app>/production.json   Direct production builds, when published
apps/<app>/latest.json       Legacy daily direct builds
apps/<app>/store.json    What store builds check
scripts/                 Signing files, and writing the two files above
.github/workflows/
  publish.yml            Called by an app's release workflow: signs, publishes, updates latest.json
  announce.yml           Run by hand when a store has a version live: updates store.json
```

Installers are attached to the releases tagged `<app>-v<version>`. The app
reads its file from:

```
https://raw.githubusercontent.com/g3techhq/releases/main/apps/<app>/latest.json
https://raw.githubusercontent.com/g3techhq/releases/main/apps/<app>/store.json
```

Both are the Tauri updater's format: a `version`, and a `platforms` table of
`url` (and, for a download, `signature`) per platform. GitHub caches raw
files for up to five minutes, so a release reaches apps within that.

Store builds read their own file because each store goes live on its own
schedule. A sideloaded release must not tell a Play user about a version
Play does not have yet.

## Adding an app

1. **A signing key**, once per app, outside any repository:

   ```bash
   node scripts/release-signing.mjs keygen ~/.g3-release <app>
   ```

   `<app>-updater.pub` goes in the app's source (it is public).
   `<app>-updater.key` goes in the app repository's `UPDATER_KEY` secret,
   plus an offline backup: an app only ever trusts the key it was built
   with, so a lost key strands every install.

2. **The app** enables g3-native-plugins' `updater` and configures it with
   that public key, its version and its file here:

   ```rust
   UpdaterConfig::new(UPDATER_PUBLIC_KEY, env!("CARGO_PKG_VERSION"))
       .endpoint("https://raw.githubusercontent.com/g3techhq/releases/main/apps/<app>/latest.json")
   ```

   A store build points at `store.json` instead. On Android, a sideloaded
   build also enables `updater-install` (which lets it install APKs); a Play
   build must not, since Play restricts that permission.

3. **A token that can publish here**, in the app repository's
   `RELEASES_TOKEN` secret: a fine-grained personal access token with
   *Contents: read and write* on `g3techhq/releases` only.

4. **The app's release workflow** builds its files, uploads them as
   artifacts, and calls `publish.yml`:

   ```yaml
   publish:
     needs: [android, windows]
     uses: g3techhq/releases/.github/workflows/publish.yml@main
     with:
       app: <app>
       version: ${{ needs.prepare.outputs.version }}
       artifacts: release-*
       files: |
         android=App_1.2.0.apk
         windows-x86_64-nsis=App_1.2.0_x64-setup.zip
       attach: App_1.2.0_x64-setup.exe   # on the release page only, for a first install
       key_file: src/updater.rs           # checked against UPDATER_KEY
     secrets:
       updater_key: ${{ secrets.UPDATER_KEY }}
       releases_token: ${{ secrets.RELEASES_TOKEN }}
   ```

   `publish.yml` signs each file, publishes the release, and only then
   writes `latest.json`, so no app is sent to a file that is not there yet.
   File names may use letters, digits, `.`, `_` and `-`: GitHub renames
   anything else on upload, which would break its URL.

## Publishing from a workstation

`scripts/publish-local.mjs` does what `publish.yml` does, from a machine
with the app's secret key, `gh` logged in with push access here, and a
clean checkout of this repository on `main`:

```bash
node scripts/publish-local.mjs --app <app> --version <x.y.z> --key ~/.g3-release/<app>-updater.key   --file <platform>=<path> [--file ...] [--attach <path> ...] [--notes <text or @file>]   [--source <repo@sha>] [--public-key <file|text>] [--name <App name>] [--prerelease] [--dry-run]
```

For example:

```bash
node scripts/publish-local.mjs --app ad-sentinel --version 1.2.0   --key ~/.g3-release/ad-sentinel-updater.key   --public-key ../ad-sentinel/src/updater.rs   --file android=dist/AdSentinel_1.2.0.apk   --file windows-x86_64-nsis=dist/AdSentinel_1.2.0_x64-setup.zip   --attach dist/AdSentinel_1.2.0_x64-setup.exe   --notes @notes.md --source Gateway3B/ad-sentinel@0123abc
```

It refuses a tag or release `<app>-v<version>` that already exists, a
version not newer than the current `latest.json`, and a key that is not
the one in `--public-key` (a `.pub` file, a source file holding the key,
or the key itself). Then it signs each `--file` (signatures go to a
temporary folder, not beside the files), creates the release as a draft
titled `<App> <version>` on `main`, uploads the files, their `.minisig`
signatures and the `--attach` extras, checks they are all on the draft,
publishes it (never marked latest),
and only then writes `apps/<app>/latest.json`, commits
`release(<app>): <version> on latest` and pushes to `main`, pulling with
rebase and retrying if another release got there first.

When it stops halfway, run the same command with the same files again. A
release made from the same `--source` and holding the same files (compared by
SHA-256) is carried on with: a draft is completed and published, or only the
feed is written. Anything else under the tag is refused.

`--notes` goes on the release page and into `latest.json`; `--source`
adds "Built from <repo@sha>" to the release page only. `--prerelease`
marks the GitHub release as a pre-release, but `latest.json` still points
installs at it. `--dry-run` checks everything, signs into a temporary
folder and prints the commands and `latest.json` it would write, creating
nothing.

If the release is created but a later step fails, the script says so and
leaves `latest.json` alone: no install is sent anywhere until it is pushed.

### An app's own public repository

An app whose source repository is public can keep its releases there
instead, where they download anonymously:

```bash
node scripts/publish-local.mjs --repo <owner/name> --manifest asset --app <app> --version <x.y.z> ...
```

`--repo <owner/name>` publishes the release in that repository (default
`g3techhq/releases`). `--manifest asset` (default `commit`) builds
`latest.json` the same way but uploads it as an asset of the release instead
of committing it here, so this checkout is neither needed nor touched. The
release is then tagged `v<version>` (`--tag <tag>` overrides the tag in
either mode), created as a draft on the `--source` commit when `--source`
names the same repository (otherwise on `main`), checked to have every file,
and only then published as a normal release marked latest. The app reads:

```
https://github.com/<owner/name>/releases/latest/download/latest.json
```

The "must be newer" check reads that URL. `--prerelease` is refused with
`--manifest asset`: GitHub's latest release is never a pre-release, so the URL
would not serve it.

### Over-the-air pages (hosted apps)

A hosted app (the web build in the WebView beside a native host) also takes
its page over the air. `--page <target>=<zip>` (`android`, `ios`, `windows`,
`darwin`, `linux`) adds a page to the release. A store build's page is keyed by
its store as well (`android-google_play`, `ios-app_store`). A page is built for
one distribution, so a store build (g3-brand's `page_updates`) reads only its own
from its channel's feed (`production.json` for production) and never a direct
build's. The zip comes from
`scripts/page-archive.mjs <web-hosted/public> <out.zip>`. It is signed like
the files and listed under `pages` with `--page-abi`
(`scripts/page-abi.mjs <crate>` reads it from the dioxus-hosted the app builds
with) and `host_min`. In a full release `host_min` is the release's version.
`--page-only` publishes pages alone (tag `<app>-page-v<version>`, or
`page-v<version>` with `--manifest asset`) for the hosts of the current
release, leaving `version` and `platforms` as they are. Every later release
must be newer than the newest page. `--page-host-fingerprint <hex>`
(`scripts/host-fingerprint.mjs <crate>`: a hash of what the page can reach in
its host) lets a page reach further back. When it matches the current page's,
the new page keeps that page's `host_min`, so installs of earlier releases with
the same native side take it over the air. `--page-only` is refused when the
fingerprint differs. g3-native-plugins' updater installs a
page that fits; see its README.

## Announcing a store release

Once a store has the version live, run **Announce a store release** from the
Actions tab:

| Input | Example |
| --- | --- |
| app | `ad-sentinel` |
| version | `1.2.0` |
| stores | `android-store=https://play.google.com/store/apps/details?id=net.example ios-store=https://apps.apple.com/app/id123` |

It merges into `store.json`: announcing iOS a day after Android keeps the
Android entry for the same version. An app's release workflow can also pass
`stores:` to `publish.yml` to list a store page alongside its downloads.

## Platform names

A build looks itself up as `{target}-{arch}-{installer}`, then
`{target}-{installer}`, then `{target}-{arch}`, then `{target}`, and a store
entry (`{target}-store`) last:

| | Values |
| --- | --- |
| target | `android`, `ios`, `windows`, `darwin`, `linux` |
| arch | `aarch64`, `x86_64`, `armv7`, `i686` |
| installer | `apk`, `ipa`, `nsis`, `msi`, `app`, `appimage`, `deb`, `store` |

`android` is enough for a universal APK. `windows-x86_64-nsis` for dx's
NSIS update archive.

## Development

```bash
node --test tests/*.mjs
```

The scripts are Node ES modules on the standard library only. Keys and
signatures are minisign's format, so `minisign -V -P <key> -m <file>` checks
a release file by hand.
