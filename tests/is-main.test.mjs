import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "../scripts/is-main.mjs";

const checkout = join(dirname(fileURLToPath(import.meta.url)), "..");

test("a script counts as run directly only for its own path", () => {
  const archive = join(checkout, "scripts", "page-archive.mjs");
  const url = new URL("../scripts/page-archive.mjs", import.meta.url).href;
  assert.equal(isMain(url, archive), true);
  assert.equal(isMain(url, join(checkout, "scripts", "page-abi.mjs")), false);
  assert.equal(isMain(url, undefined), false);
  assert.equal(isMain(url, join(checkout, "scripts", "missing.mjs")), false);
});

// A project builds with `../releases` linked to this checkout (a junction on
// Windows); a script run through the link used to skip its work and exit 0.
test("a script run through a linked checkout still does its work", () => {
  const scratch = mkdtempSync(join(tmpdir(), "releases-link-"));
  try {
    const linked = join(scratch, "releases");
    symlinkSync(checkout, linked, "junction");
    const page = join(scratch, "page");
    mkdirSync(page);
    writeFileSync(join(page, "index.html"), "<!doctype html>");
    const out = join(scratch, "page.zip");
    const run = spawnSync(process.execPath, [join(linked, "scripts", "page-archive.mjs"), page, out], {
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(existsSync(out), `no archive written; stdout: ${run.stdout}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
