/**
 * Zips the built extension (dist/) into release/variant-handler-v<version>.zip.
 * Run through `npm run package`, which builds first. The zip is a local
 * artifact: upload it to the GitHub Release instead of committing it.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { createZip } from './zipWriter';

const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
const distDir = 'dist';

const files = (readdirSync(distDir, { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name))
  .sort();

const zip = createZip(
  files.map((file) => ({ name: relative(distDir, file).split(sep).join('/'), data: readFileSync(file) })),
);

mkdirSync('release', { recursive: true });
const outFile = `release/variant-handler-v${version}.zip`;
writeFileSync(outFile, zip);
console.log(`Packaged ${outFile} (${files.length} files, ${(zip.length / 1024).toFixed(0)} KB)`);
