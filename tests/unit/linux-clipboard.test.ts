import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createClipboardReader } from "../../src/adapters/linux/clipboard-image.ts";

describe("linux clipboard content", () => {
  it("parses file manager URI lists and ignores remote hosts", async () => {
    const reader = createClipboardReader({
      environment: { WAYLAND_DISPLAY: "wayland-0" },
      execute: async (_command, args) => {
        if (args.includes("text/uri-list"))
          return Buffer.from(
            "file:///tmp/a%20b.txt\r\nfile://server/share/c.txt\r\nfile://localhost/tmp/d.txt\r\n",
            "utf8",
          );
        return Buffer.alloc(0);
      },
    });
    assert.deepEqual(await reader.readFiles?.(), ["/tmp/a b.txt", "/tmp/d.txt"]);
  });

  it("reads plain text and returns null for an empty clipboard", async () => {
    let text = "hello\nworld";
    const reader = createClipboardReader({
      environment: { WAYLAND_DISPLAY: "wayland-0" },
      execute: async () => Buffer.from(text, "utf8"),
    });
    assert.equal(await reader.readText?.(), "hello\nworld");
    text = "";
    assert.equal(await reader.readText?.(), null);
  });
});
