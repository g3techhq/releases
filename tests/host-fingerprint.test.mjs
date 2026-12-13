import assert from "node:assert/strict";
import test from "node:test";
import { manifestPart } from "../scripts/host-fingerprint.mjs";

const manifest = (version, dependency = '"=0.8.0"') =>
  [
    "[package]",
    'name = "app"',
    `version = "${version}"`,
    'edition = "2024"',
    "",
    "[dependencies]",
    `dioxus = ${dependency}`,
    'serde = { version = "1" }',
    "",
  ].join("\n");

test("raising the package version leaves the manifest part alone", () => {
  // A page-only release has to raise it, so it must not read as a new host.
  assert.equal(manifestPart(manifest("0.1.18")), manifestPart(manifest("0.1.19")));
});

test("a dependency change still changes the manifest part", () => {
  assert.notEqual(manifestPart(manifest("0.1.18")), manifestPart(manifest("0.1.18", '"=0.8.1"')));
});

test("only the package's own version is left out", () => {
  const part = manifestPart(manifest("0.1.18"));
  assert.doesNotMatch(part, /0\.1\.18/);
  assert.match(part, /serde = \{ version = "1" \}/);
  assert.match(part, /name = "app"/);
});

test("line endings do not matter", () => {
  assert.equal(manifestPart(manifest("1.0.0").replace(/\n/g, "\r\n")), manifestPart(manifest("1.0.0")));
});
