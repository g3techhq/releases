// Whether a script was run directly (`node scripts/x.mjs`) rather than imported.
//
// Node gives `import.meta.url` with links resolved, but `process.argv[1]` as
// typed. Run through a symlink or a Windows junction (a project's
// `../releases` linked to this checkout) the two differ, and a plain
// comparison quietly skips the script's work, so both sides are resolved.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function isMain(moduleUrl, script = process.argv[1]) {
  if (!script) return false;
  try {
    return realpathSync.native(fileURLToPath(moduleUrl)) === realpathSync.native(script);
  } catch {
    return false;
  }
}
