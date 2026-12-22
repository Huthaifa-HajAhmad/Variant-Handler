import { inflateRawSync } from 'node:zlib';
import { describe, it, expect } from 'vitest';
import { crc32, createZip } from '../../scripts/zipWriter';

/** Reads every entry back out of a zip buffer using its central directory. */
function readZip(zip: Buffer): Record<string, string> {
  const endOffset = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(endOffset + 10);
  let offset = zip.readUInt32LE(endOffset + 16);
  const files: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(offset)).toBe(0x02014b50);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength);
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = inflateRawSync(zip.subarray(dataStart, dataStart + compressedSize));
    expect(zip.readUInt32LE(offset + 16)).toBe(crc32(data));
    files[name] = data.toString('utf8');
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

describe('zip writer used by npm run package', () => {
  it('computes the standard CRC-32 check value', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });

  it('writes a zip whose entries read back unchanged, with forward-slash paths', () => {
    const zip = createZip([
      { name: 'manifest.json', data: Buffer.from('{"manifest_version":3}') },
      { name: 'assets/main.js', data: Buffer.from('console.log("hi");'.repeat(50)) },
      { name: 'empty.txt', data: Buffer.alloc(0) },
    ]);
    expect(readZip(zip)).toEqual({
      'manifest.json': '{"manifest_version":3}',
      'assets/main.js': 'console.log("hi");'.repeat(50),
      'empty.txt': '',
    });
  });
});
