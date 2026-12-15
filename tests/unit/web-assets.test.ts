import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createContext, runInContext } from "node:vm";

import { createAssetSource, type WebAssetSource } from "../../src/web/assets.ts";

it("waits for every Web attachment and keeps the input through a failed upload", async () => {
  const script = await readFile(new URL("../../src/web/static/app.js", import.meta.url), "utf8");
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  const submissions: unknown[] = [];
  const context = createContext({
    uploadChunkedAttachment: (file: { name: string }) =>
      file.name === "a" ? first.promise : second.promise,
    postJson: async (_: string, body: unknown) => {
      submissions.push(JSON.parse(JSON.stringify(body)));
      return { ok: true };
    },
  });
  runInContext(
    `
    ${script.slice(script.indexOf("async function handleSend()"), script.indexOf("async function handleSlashCommand("))}
    ${script.slice(script.indexOf("async function prepareImageFile("), script.indexOf("const UPLOAD_CHUNK_BYTES"))}
    const state = { snapshot: {sessionId:"s"}, attachments: [], pastedBlocks: [], pendingAttachments: new Set() };
    const API = { message: "/api/message" }, IMAGE_TYPES = new Set(), MAX_FILE_BYTES = 20, MAX_ATTACHMENTS = 10;
    let pendingScroll = false;
    const dom = {composerInput: {value:"inspect",focus(){}}};
    const renderComposer=()=>{}, refreshAttachmentDelivery=()=>{}, autoGrowComposer=()=>{},
      showToast=()=>{}, hideFileSuggestions=()=>{}, expandPastedBlocks=t=>t;
    const events = {};
    const listen = (name, cb) => { events[name] = cb; };
    dom.composerInput.addEventListener = listen;
    dom.composer = dom.attachBtn = dom.attachPathBtn = dom.imageInput = { addEventListener: listen };
    ${script.slice(script.indexOf('dom.composerInput.addEventListener("paste"'), script.indexOf('dom.stopBtn.addEventListener("click"'))}
    const jobs = [];
    const upload = addFiles;
    addFiles = files => jobs.push(upload(files));
    events.paste({ clipboardData: {files:[{name:"a",size:1}]}, preventDefault(){} });
    events.drop({ dataTransfer: {files:[{name:"b",size:1}]}, preventDefault(){} });
    dom.imageInput.files = [{name:"oversize",size:21}];
    events.change();
    const [a,b,c] = jobs;
  `,
    context,
  );
  await runInContext("c.then(handleSend)", context);
  assert.deepEqual(submissions, []);
  first.resolve({ attachment: { path: "/workspace/a" } });
  await runInContext("a.then(handleSend)", context);
  assert.deepEqual(submissions, []);
  second.resolve(null);
  await runInContext("b.then(handleSend)", context);
  assert.deepEqual(submissions, [
    { text: "inspect", sessionId: "s", attachments: [{ path: "/workspace/a" }] },
  ]);
});

it("reserves Web attachment slots across uploads and paths and ignores old sessions", async () => {
  const script = await readFile(new URL("../../src/web/static/app.js", import.meta.url), "utf8");
  const upload = Promise.withResolvers<unknown>();
  const path = Promise.withResolvers<unknown>();
  let uploads = 0;
  let copies = 0;
  const context = createContext({
    uploadChunkedAttachment: () => {
      uploads++;
      return upload.promise;
    },
    postJson: () => {
      copies++;
      return path.promise;
    },
  });
  runInContext(
    `
    ${script.slice(script.indexOf("async function prepareImageFile("), script.indexOf("const UPLOAD_CHUNK_BYTES"))}
    const state = { snapshot:{sessionId:"s"}, attachments: [{path:"a"}], pendingAttachments:new Set() };
    const API = {}, IMAGE_TYPES = new Set(), MAX_FILE_BYTES = 20, MAX_ATTACHMENTS = 2;
    let plans = 0;
    const renderComposer=()=>{}, refreshAttachmentDelivery=()=>plans++, showToast=()=>{};
    const files = addFiles([{name:"b",size:1}, {name:"c",size:1}]);
    const extra = addFiles([{name:"d",size:1}]);
    const copy = addPathToDraft("/tmp/e", true);
    `,
    context,
  );
  upload.resolve({ attachment: { path: "b" } });
  await runInContext("Promise.all([files,extra])", context);
  assert.equal(uploads, 1);
  assert.equal(copies, 0);
  assert.equal(await runInContext("copy", context), false);
  assert.equal(runInContext("state.attachments.length", context), 2);
  assert.equal(runInContext("plans", context), 1);
  runInContext(
    `
    state.attachments = [];
    const old = addPathToDraft("/tmp/f", true);
    state.pendingAttachments.clear();
    state.snapshot = {sessionId:"next"};
  `,
    context,
  );
  path.resolve({ attachment: { path: "f" } });
  assert.equal(await runInContext("old", context), false);
  assert.equal(runInContext("state.attachments.length", context), 0);
  assert.equal(runInContext("plans", context), 1);
});

it("removes only the selected Web attachment from the outgoing body, even with identical names", async () => {
  const script = await readFile(new URL("../../src/web/static/app.js", import.meta.url), "utf8");
  const ranges = [
    ["function renderAttachChips()", "function formatBytes("],
    ["async function handleSend()", "async function handleSlashCommand("],
  ] as const;
  const functions = ranges
    .map(([start, end]) => script.slice(script.indexOf(start), script.indexOf(end)))
    .join("\n");
  const submissions: unknown[] = [];
  const context = createContext({
    postJson: async (_: string, body: unknown) => {
      submissions.push(JSON.parse(JSON.stringify(body)));
      return { ok: true };
    },
  });
  await runInContext(
    `
    ${functions}
    const state = { snapshot: null, attachments: [], pastedBlocks: [], pendingAttachments: new Set() };
    const API = { message: "/api/message", attachments: "/api/attachments" };
    const IMAGE_TYPES = new Set(["image/png"]), MAX_FILE_BYTES = 16;
    let attachKey = "", pendingScroll = false;
    const renderComposer = () => {}, deliveryTitle = () => "", deliveryBadge = () => "", autoGrowComposer = () => {}, expandPastedBlocks = (text) => text, hideFileSuggestions = () => {};
    const el = () => ({ children: [], append(item) { this.children.push(item); },
      replaceChildren() { this.children = []; }, setAttribute() {},
      addEventListener(_event, cb) { this.click = cb; } });
    const dom = { attachChips: el(), composerInput: { value: "", focus() {} } };
    async function sendDraft(removeAll) {
      state.attachments = ["1", "2"].map(id => ({
        id, name: "same.png", path: "/workspace/" + id + ".png",
        mediaType: "image/png", bytes: 1,
      }));
      renderAttachChips();
      const removeFirst = () => dom.attachChips.children[0].children.at(-1).click({ stopPropagation() {} });
      removeFirst();
      if (removeAll) removeFirst();
      dom.composerInput.value = "continue";
      await handleSend();
    }
    (async () => { await sendDraft(false); await sendDraft(true); })();
  `,
    context,
  );
  assert.deepEqual(submissions, [
    { text: "continue", attachments: [{ path: "/workspace/2.png" }] },
    { text: "continue" },
  ]);
});

/**
 * The static client is served from one directory, so the asset source must not
 * be able to read anything outside it: the browser controls the request path,
 * and a traversal here would hand a local file to whatever page asked for it.
 *
 * These tests use a real temporary directory: the failure modes (missing files,
 * directory entries, case-insensitive Windows paths) are filesystem behaviour,
 * so a mocked filesystem would only test the mock.
 */

const FILES: Readonly<Record<string, string>> = {
  "index.html": "<!doctype html><h1>lycwl</h1>",
  "app.css": "body { margin: 0 }",
  "app.js": "console.log('client')",
  "logo.svg": "<svg></svg>",
  "data.json": '{"ok":true}',
  "notes.txt": "plain text",
  "unknown.xyz": "mystery bytes",
  "nested/deep/file.txt": "deep file",
};

let base: string;
let root: string;
let secret: string;
let source: WebAssetSource;

before(async () => {
  base = await mkdtemp(path.join(tmpdir(), "lycwl-web-assets-"));
  root = path.join(base, "root");
  await mkdir(root, { recursive: true });
  for (const [relative, content] of Object.entries(FILES)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  // A binary asset, to prove the body is bytes and not a UTF-8 string decode.
  await writeFile(path.join(root, "pixel.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  // The file a traversal would reach if the checks were missing.
  secret = path.join(base, "secret.txt");
  await writeFile(secret, "TOP-SECRET-OUTSIDE-ROOT", "utf8");
  source = createAssetSource({ root });
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

function text(asset: NonNullable<Awaited<ReturnType<WebAssetSource["read"]>>>): string {
  return Buffer.from(asset.body).toString("utf8");
}

describe("createAssetSource: ordinary assets", () => {
  it("serves index.html for /", async () => {
    const asset = await source.read("/");
    assert.notEqual(asset, null);
    if (asset === null) return;
    assert.match(text(asset), /<h1>lycwl<\/h1>/);
    assert.match(asset.contentType, /^text\/html/u);
  });

  it("serves a nested file", async () => {
    const asset = await source.read("/nested/deep/file.txt");
    assert.notEqual(asset, null);
    if (asset === null) return;
    assert.equal(text(asset), "deep file");
    assert.match(asset.contentType, /^text\/plain/u);
  });

  it("decodes percent-encoded pathnames", async () => {
    const asset = await source.read("/nested/deep/file%2Etxt");
    assert.notEqual(asset, null);
    if (asset === null) return;
    assert.equal(text(asset), "deep file");
  });

  it("serves a binary file as bytes", async () => {
    const asset = await source.read("/pixel.png");
    assert.notEqual(asset, null);
    if (asset === null) return;
    assert.deepEqual([...asset.body], [0x89, 0x50, 0x4e, 0x47]);
    assert.equal(asset.contentType, "image/png");
  });

  it("returns null for a missing file", async () => {
    assert.equal(await source.read("/does-not-exist.html"), null);
  });
});

describe("createAssetSource: content types", () => {
  const CASES: readonly (readonly [pathname: string, contentType: RegExp])[] = [
    ["/app.css", /^text\/css/u],
    ["/app.js", /^text\/javascript/u],
    ["/logo.svg", /^image\/svg\+xml$/u],
    ["/data.json", /^application\/json/u],
    ["/notes.txt", /^text\/plain/u],
  ];

  for (const [pathname, contentType] of CASES) {
    it(`serves ${pathname} as ${contentType}`, async () => {
      const asset = await source.read(pathname);
      assert.notEqual(asset, null);
      if (asset === null) return;
      assert.match(asset.contentType, contentType);
    });
  }

  it("serves an unknown extension as octet-stream instead of guessing", async () => {
    const asset = await source.read("/unknown.xyz");
    assert.notEqual(asset, null);
    if (asset === null) return;
    assert.equal(asset.contentType, "application/octet-stream");
  });
});

describe("createAssetSource: path traversal", () => {
  const TRAVERSALS: readonly string[] = [
    "/../secret.txt",
    "/../../secret.txt",
    "..%2Fsecret.txt",
    "/..%2Fsecret.txt",
    "/nested/%2e%2e/%2e%2e/secret.txt",
    "\\\\server\\share\\secret.txt",
    "..\\secret.txt",
    "/%00",
    "/nested/file.txt%00.png",
    "C:/Windows/win.ini",
    "/nested:stream/secret.txt",
  ];

  for (const pathname of TRAVERSALS) {
    it(`refuses ${JSON.stringify(pathname)}`, async () => {
      assert.equal(await source.read(pathname), null);
    });
  }

  it("never exposes the sibling file even though it exists", async () => {
    const outside = await source.read("/../secret.txt");
    assert.equal(outside, null);
    // Sanity: the path really does point at a readable file outside the root.
    assert.match(await readFile(secret, "utf8"), /TOP-SECRET/u);
  });
});

it("folds long pasted text and restores it in order", async () => {
  const script = await readFile(new URL("../../src/web/static/app.js", import.meta.url), "utf8");
  const start = script.indexOf("function pasteLineCount(");
  const end = script.indexOf("function insertPastedText(");
  const context = createContext({});
  const result = await runInContext(
    `const PASTE_BLOCK_LINES = 10, PASTE_BLOCK_CHARS = 800;
    ${script.slice(start, end)}
    const lines = Array.from({ length: 11 }, (_, i) => "line " + (i + 1)).join("\\n");
    const blocks = [{ label: pasteLabel(lines), text: lines }];
    ({
      fold: shouldFoldPaste(lines),
      label: pasteLabel(lines),
      expanded: expandPastedBlocks("read " + blocks[0].label, blocks),
      short: shouldFoldPaste("short"),
    });`,
    context,
  );
  assert.equal(result.fold, true);
  assert.equal(result.label, "[已粘贴 11 行]");
  assert.match(result.expanded, /read line 1\nline 2/u);
  assert.equal(result.short, false);
});
