import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { openZip, ZipError } from "../../src/adapters/tools/zip-reader.ts";
import { buildZip } from "../fakes/zip-builder.ts";

function centralDirectoryOffset(bytes: Buffer): number {
  return bytes.readUInt32LE(bytes.length - 22 + 16);
}

describe("zip reader", () => {
  it("reads a stored entry", () => {
    const bytes = buildZip({ "a.txt": "hello" });
    const archive = openZip(bytes);
    const entry = archive.entries.find((candidate) => candidate.name === "a.txt");
    assert.ok(entry !== undefined);
    assert.equal(archive.read(entry, 1024).toString("utf8"), "hello");
  });

  it("rejects a non-ZIP buffer", () => {
    assert.throws(() => openZip(Buffer.from("not a zip")), ZipError);
  });

  it("rejects ZIP64 sentinels", () => {
    const bytes = buildZip({ "a.txt": "hello" });
    bytes.writeUInt32LE(0xffffffff, centralDirectoryOffset(bytes) + 20);
    assert.throws(() => openZip(bytes), { code: "zip64_unsupported" });
  });

  it("rejects encrypted entries before inflating", () => {
    const bytes = buildZip({ "a.txt": "hello" });
    const central = centralDirectoryOffset(bytes);
    bytes.writeUInt16LE(bytes.readUInt16LE(central + 8) | 0x1, central + 8);
    const archive = openZip(bytes);
    const entry = archive.entries[0];
    assert.ok(entry !== undefined);
    assert.throws(() => archive.read(entry, 1024), { code: "encrypted_archive" });
  });

  it("refuses an entry whose declared size exceeds the limit", () => {
    const bytes = buildZip({ "a.txt": "hello" });
    const central = centralDirectoryOffset(bytes);
    bytes.writeUInt32LE(4096, central + 24);
    const archive = openZip(bytes);
    const entry = archive.entries[0];
    assert.ok(entry !== undefined);
    assert.throws(() => archive.read(entry, 1024), { code: "archive_entry_too_large" });
  });
});
