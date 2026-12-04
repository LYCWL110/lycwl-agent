import { inflateRawSync } from "node:zlib";

/**
 * Minimal read-only ZIP central-directory parser.
 *
 * Only what document readers need: enumerate entries and inflate one entry into
 * memory under a hard cap. Nothing is written to disk, so entry paths cannot
 * escape the workspace.
 */
export type ZipEntry = Readonly<{
  name: string;
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}>;

export type ZipArchive = Readonly<{
  entries: readonly ZipEntry[];
  read: (entry: ZipEntry, maxBytes: number) => Buffer;
}>;

export class ZipError extends Error {
  readonly code:
    | "invalid_archive"
    | "zip64_unsupported"
    | "encrypted_archive"
    | "archive_entry_too_large"
    | "archive_entry_unreadable";

  constructor(code: ZipError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_DIRECTORY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const MAX_EXPANDED_BYTES = 64 * 1024 * 1024;

export function openZip(bytes: Buffer): ZipArchive {
  const eocd = findEndOfCentralDirectory(bytes);
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const directorySize = bytes.readUInt32LE(eocd + 12);
  const directoryOffset = bytes.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff)
    throw new ZipError("zip64_unsupported", "ZIP64 archives are not supported");
  if (directoryOffset + directorySize > bytes.length)
    throw new ZipError("invalid_archive", "ZIP central directory is out of bounds");

  const entries: ZipEntry[] = [];
  let position = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (position + 46 > bytes.length || bytes.readUInt32LE(position) !== CENTRAL_DIRECTORY)
      throw new ZipError("invalid_archive", "ZIP central directory entry is invalid");
    const flags = bytes.readUInt16LE(position + 8);
    const method = bytes.readUInt16LE(position + 10);
    const compressedSize = bytes.readUInt32LE(position + 20);
    const uncompressedSize = bytes.readUInt32LE(position + 24);
    const nameLength = bytes.readUInt16LE(position + 28);
    const extraLength = bytes.readUInt16LE(position + 30);
    const commentLength = bytes.readUInt16LE(position + 32);
    const localHeaderOffset = bytes.readUInt32LE(position + 42);
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    )
      throw new ZipError("zip64_unsupported", "ZIP64 entries are not supported");
    const nameStart = position + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > bytes.length)
      throw new ZipError("invalid_archive", "ZIP entry name is out of bounds");
    entries.push({
      name: bytes.subarray(nameStart, nameEnd).toString("utf8"),
      flags,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    position = nameEnd + extraLength + commentLength;
  }

  let remainingBytes = MAX_EXPANDED_BYTES;
  function read(entry: ZipEntry, perEntryLimit: number): Buffer {
    const maxBytes = Math.min(perEntryLimit, remainingBytes);
    if ((entry.flags & 0x1) !== 0)
      throw new ZipError("encrypted_archive", "encrypted ZIP entries are not supported");
    if (entry.uncompressedSize > maxBytes)
      throw new ZipError("archive_entry_too_large", "ZIP entry exceeds the read limit");
    const local = entry.localHeaderOffset;
    if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== LOCAL_HEADER)
      throw new ZipError("invalid_archive", "ZIP local header is invalid");
    const dataStart = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > bytes.length)
      throw new ZipError("invalid_archive", "ZIP entry data is out of bounds");
    const compressed = bytes.subarray(dataStart, dataEnd);
    if (entry.method === 0) {
      if (compressed.length > maxBytes)
        throw new ZipError("archive_entry_too_large", "ZIP entry exceeds the read limit");
      remainingBytes -= compressed.length;
      return compressed;
    }
    if (entry.method !== 8)
      throw new ZipError("archive_entry_unreadable", "ZIP compression method is not supported");
    try {
      const decoded = inflateRawSync(compressed, { maxOutputLength: Math.max(1, maxBytes) });
      if (decoded.length > maxBytes)
        throw new ZipError("archive_entry_too_large", "ZIP entries exceed the read limit");
      remainingBytes -= decoded.length;
      return decoded;
    } catch (error) {
      if (error instanceof ZipError) throw error;
      throw new ZipError("archive_entry_unreadable", "ZIP entry could not be inflated");
    }
  }

  return { entries, read };
}

function findEndOfCentralDirectory(bytes: Buffer): number {
  const lowest = Math.max(0, bytes.length - 65_557);
  for (let position = bytes.length - 22; position >= lowest; position -= 1) {
    if (bytes.readUInt32LE(position) !== END_OF_CENTRAL_DIRECTORY) continue;
    const commentLength = bytes.readUInt16LE(position + 20);
    if (position + 22 + commentLength <= bytes.length) return position;
  }
  throw new ZipError("invalid_archive", "not a ZIP archive");
}
