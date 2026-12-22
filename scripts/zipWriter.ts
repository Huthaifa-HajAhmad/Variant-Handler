/**
 * Minimal zip writer (deflate compression, no zip64) for packaging the
 * extension. It uses only Node's built-in zlib, so `npm run package` works the
 * same on Windows, macOS and Linux without a system `zip` or `tar` command.
 */
import { deflateRawSync } from 'node:zlib';

export interface ZipEntry {
  /** Path inside the zip, always with forward slashes. */
  name: string;
  data: Buffer;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** CRC-32 checksum, the integrity check every zip entry stores. */
export function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// Fixed MS-DOS timestamp (1 Jan 2000) so the same build gives the same zip bytes.
const DOS_TIME = 0;
const DOS_DATE = ((2000 - 1980) << 9) | (1 << 5) | 1;

/** Header fields shared by the local header and the central directory record. */
function commonFields(crc: number, compressedSize: number, size: number, nameLength: number): Buffer {
  const b = Buffer.alloc(26);
  b.writeUInt16LE(20, 0); // version needed to extract (2.0)
  b.writeUInt16LE(0x0800, 2); // flag: file names are UTF-8
  b.writeUInt16LE(8, 4); // compression method: deflate
  b.writeUInt16LE(DOS_TIME, 6);
  b.writeUInt16LE(DOS_DATE, 8);
  b.writeUInt32LE(crc, 10);
  b.writeUInt32LE(compressedSize, 14);
  b.writeUInt32LE(size, 18);
  b.writeUInt16LE(nameLength, 22);
  b.writeUInt16LE(0, 24); // extra field length
  return b;
}

export function createZip(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const compressed = deflateRawSync(entry.data);
    const fields = commonFields(crc32(entry.data), compressed.length, entry.data.length, name.length);

    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), fields, name, compressed]);
    const centralTail = Buffer.alloc(14); // comment length, disk number, attributes: all zero
    centralTail.writeUInt32LE(offset, 10); // where this entry's local header starts
    const central = Buffer.concat([Buffer.from([0x50, 0x4b, 0x01, 0x02, 20, 0]), fields, centralTail, name]);

    localParts.push(local);
    centralParts.push(central);
    offset += local.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}
