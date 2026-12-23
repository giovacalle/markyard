// Writes a `.br` and a `.gz` copy next to every text file of a built `web/dist`, for
// `static-host.mjs` to send. The Docker build runs it once: `node host-node/precompress.mjs web/dist`.
// It imports only Node modules, because that build stage has no BFF dependencies.

import { readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

/** Types worth compressing; images and woff2 fonts already are. */
const COMPRESSIBLE = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".map",
  ".json",
  ".webmanifest",
  ".svg",
  ".txt",
  ".xml",
]);

export const isCompressible = (filePath) => COMPRESSIBLE.has(extname(filePath).toLowerCase());

/**
 * Encodings a file may have a compressed copy in, next to it (`app.js.br`), best first. Without
 * copies the static host sends every file as it is.
 */
export const ENCODINGS = Object.freeze([
  { name: "br", suffix: ".br" },
  { name: "gzip", suffix: ".gz" },
]);

/** Below this a compressed answer saves no network packet. */
const MIN_BYTES = 1024;

const COMPRESS = {
  br: (data) =>
    promisify(brotliCompress)(data, {
      params: { [constants.BROTLI_PARAM_SIZE_HINT]: data.length },
    }),
  gzip: (data) => promisify(gzip)(data, { level: constants.Z_BEST_COMPRESSION }),
};

/** @param {string} distDir */
export const precompress = async (distDir) => {
  const entries = await readdir(distDir, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && isCompressible(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
  let copies = 0;
  // All at once: zlib compresses on the thread pool, which bounds how many run together.
  await Promise.all(
    files.map(async (file) => {
      const data = await readFile(file);
      if (data.length < MIN_BYTES) return;
      for (const { name, suffix } of ENCODINGS) {
        const encoded = await COMPRESS[name](data);
        if (encoded.length >= data.length) continue;
        await writeFile(`${file}${suffix}`, encoded);
        copies++;
      }
    }),
  );
  return copies;
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const distDir = process.argv[2];
  if (distDir === undefined) throw new Error("usage: precompress.mjs <dist folder>");
  console.log(`precompress: ${await precompress(distDir)} files written`);
}
