// Zips a hosted app's page (its web build, `index.html` at the top) for an
// over-the-air page update: the archive `dioxus::hosted::pages::install`
// unpacks.
//
//   node scripts/page-archive.mjs <page directory> <out.zip>
//
// dx builds the page into target/dx/<app>/<profile>/web-hosted/public. The
// brotli copies (`.br`) are left out, as dx leaves them out of the bundle:
// the host serves files as they are. Entries are sorted and carry a fixed
// date, so the same page always makes the same archive.
import { deflateRawSync, crc32 } from "node:zlib";
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Every file under `dir` the page needs, as paths relative to it with `/`. */
export function pageFiles(dir) {
  return readdirSync(dir, { recursive: true })
    .map((name) => String(name))
    .filter((name) => statSync(join(dir, name)).isFile() && !name.endsWith(".br"))
    .map((name) => name.split(sep).join("/"))
    .sort();
}

/** A zip of `files` (relative paths) under `dir`, deflated. */
export function zipPage(dir, files = pageFiles(dir)) {
  if (!files.includes("index.html")) throw new Error(`${dir} has no index.html: is it a page?`);
  const locals = [];
  const centrals = [];
  let offset = 0;
  // 1980-01-01 00:00, the earliest date zip can say.
  const time = 0;
  const date = (0 << 9) | (1 << 5) | 1;
  for (const name of files) {
    const data = readFileSync(join(dir, name));
    const packed = deflateRawSync(data, { level: 9 });
    const stored = packed.length >= data.length;
    const body = stored ? data : packed;
    const crc = crc32(data);
    const nameBytes = Buffer.from(name, "utf8");
    const header = (signature, central) => {
      const fields = Buffer.alloc(central ? 46 : 30);
      let at = 0;
      const u32 = (v) => { fields.writeUInt32LE(v >>> 0, at); at += 4; };
      const u16 = (v) => { fields.writeUInt16LE(v, at); at += 2; };
      u32(signature);
      if (central) u16(20); // made by
      u16(20); // version needed
      u16(0x0800); // UTF-8 names
      u16(stored ? 0 : 8);
      u16(time);
      u16(date);
      u32(crc);
      u32(body.length);
      u32(data.length);
      u16(nameBytes.length);
      u16(0); // extra
      if (central) {
        u16(0); // comment
        u16(0); // disk
        u16(0); // internal attributes
        u32(0); // external attributes
        u32(offset);
      }
      return Buffer.concat([fields, nameBytes]);
    };
    const local = Buffer.concat([header(0x04034b50, false), body]);
    centrals.push(header(0x02014b50, true));
    locals.push(local);
    offset += local.length;
  }
  if (files.length > 0xffff || offset > 0xffffffff) throw new Error("The page is too big for a zip");
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [dir, out] = process.argv.slice(2);
  if (!dir || !out) {
    console.error("Usage: node scripts/page-archive.mjs <page directory> <out.zip>");
    process.exit(1);
  }
  if (!existsSync(dir)) {
    console.error(`No page at ${dir}`);
    process.exit(1);
  }
  const files = pageFiles(dir);
  writeFileSync(out, zipPage(dir, files));
  console.log(`Wrote ${out}: ${files.length} files from ${relative(process.cwd(), dir) || dir}`);
}
