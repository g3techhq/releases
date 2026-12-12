// Prints the page-host protocol (`dioxus::hosted::pages::ABI`) of the
// dioxus-hosted an app builds with: what `publish-local.mjs --page-abi` takes,
// so a page is offered only to hosts that speak its protocol.
//
//   node scripts/page-abi.mjs <app crate directory>
//
// Read from the source Cargo resolves for the app, so it is the dioxus-hosted
// the build used (a local checkout too, through a path override).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function pageAbi(directory, env = process.env) {
  const result = spawnSync("cargo", ["metadata", "--format-version", "1"], {
    cwd: directory,
    env,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`cargo metadata failed in ${directory}: ${result.stderr}`);
  const hosted = JSON.parse(result.stdout).packages.find((item) => item.name === "dioxus-hosted");
  if (!hosted) throw new Error(`${directory} does not build with dioxus-hosted`);
  const source = readFileSync(join(dirname(hosted.manifest_path), "src", "pages.rs"), "utf8");
  const abi = /pub const ABI: u32 = (\d+);/.exec(source)?.[1];
  if (!abi) throw new Error(`No pages::ABI in the dioxus-hosted at ${hosted.manifest_path}`);
  return Number(abi);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    console.log(pageAbi(process.argv[2] ?? "."));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
