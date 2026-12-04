import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { launchWeb } from "../../src/bootstrap/web-launch.ts";
import { parseJsonc, toPlainValue } from "../../src/domain/config/jsonc.ts";
import { readProviderConfig } from "../../src/domain/config/provider-config.ts";
import type { WebConfigRequest } from "../../src/web/protocol.ts";

async function saveConfig(url: string, request: WebConfigRequest): Promise<Response> {
  return fetch(`${url}/api/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
}

async function credentialReference(directory: string): Promise<string | null> {
  const text = await readFile(path.join(directory, "settings.jsonc"), "utf8");
  const parsed = parseJsonc(text);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return null;
  const config = readProviderConfig(toPlainValue(parsed.value));
  assert.equal(config.ok, true);
  return config.ok ? config.value.credentialRef : null;
}

async function credentialReferences(directory: string): Promise<readonly string[]> {
  const parsed = JSON.parse(await readFile(path.join(directory, "credentials.json"), "utf8")) as {
    entries?: readonly { reference?: unknown; purpose?: unknown }[];
  };
  return (parsed.entries ?? [])
    .filter((entry) => entry.purpose === "provider_api_key" && typeof entry.reference === "string")
    .map((entry) => entry.reference as string);
}

describe("web provider configuration", () => {
  it("stores keys in the same vault as the terminal and reuses the reference", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-web-config-"));
    const configDirectory = path.join(root, "config");
    const dataDirectory = path.join(root, "state");
    const launched = await launchWeb({
      workspaceRoot: root,
      configDirectory,
      dataDirectory,
      capabilityCatalog: new Map(),
      permissionMode: "full",
      enableSkills: false,
      sessionId: randomUUID(),
      port: null,
      write: () => undefined,
    });
    try {
      const initial = await saveConfig(launched.url, {
        protocol: "openai_chat",
        baseUrl: "https://api.example.test",
        model: "model-a",
        apiKey: "first-key",
        contextWindow: 128000,
        contextWindowSource: "manual",
        reasoningEffort: "high",
        imageInput: "supported",
        pdfInput: "unsupported",
      });
      assert.equal(initial.status, 200);
      const firstReference = await credentialReference(configDirectory);
      assert.match(firstReference ?? "", /^provider-[0-9a-f-]+$/u);
      assert.ok((await credentialReferences(configDirectory)).includes(firstReference ?? ""));

      const read = await fetch(`${launched.url}/api/config`);
      assert.equal(read.status, 200);
      assert.deepEqual(await read.json(), {
        ok: true,
        config: {
          configured: true,
          protocol: "openai_chat",
          baseUrl: "https://api.example.test",
          model: "model-a",
          contextWindow: 128000,
          contextWindowSource: "manual",
          reasoningEffort: "high",
          imageInput: "supported",
          pdfInput: "unsupported",
          hasCredential: true,
        },
      });

      const reuse = await saveConfig(launched.url, {
        protocol: "openai_chat",
        baseUrl: "https://api.example.test",
        model: "model-b",
        apiKey: "",
        contextWindow: 64000,
        contextWindowSource: "manual",
        reasoningEffort: "medium",
      });
      assert.equal(reuse.status, 200);
      assert.equal(await credentialReference(configDirectory), firstReference);

      const changedWithoutKey = await saveConfig(launched.url, {
        protocol: "openai_chat",
        baseUrl: "https://api2.example.test",
        model: "model-c",
        apiKey: "",
      });
      assert.equal(changedWithoutKey.status, 400);
      assert.match(await changedWithoutKey.text(), /重新填写 API Key/u);
      assert.equal(await credentialReference(configDirectory), firstReference);

      const changedWithKey = await saveConfig(launched.url, {
        protocol: "openai_chat",
        baseUrl: "https://api2.example.test",
        model: "model-c",
        apiKey: "second-key",
      });
      assert.equal(changedWithKey.status, 200);
      const secondReference = await credentialReference(configDirectory);
      assert.notEqual(secondReference, firstReference);
      const references = await credentialReferences(configDirectory);
      assert.ok(references.includes(firstReference ?? ""));
      assert.ok(references.includes(secondReference ?? ""));
    } finally {
      await launched.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stores uploads and accepts a workspace path", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-web-attach-"));
    const configDirectory = path.join(root, "config");
    const dataDirectory = path.join(root, "state");
    await writeFile(path.join(root, "notes.txt"), "hello", "utf8");
    const launched = await launchWeb({
      workspaceRoot: root,
      configDirectory,
      dataDirectory,
      capabilityCatalog: new Map(),
      permissionMode: "full",
      enableSkills: false,
      sessionId: randomUUID(),
      port: null,
      write: () => undefined,
    });
    try {
      const upload = await fetch(`${launched.url}/api/attachments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "report.txt",
          mediaType: "text/plain",
          base64: Buffer.from("uploaded", "utf8").toString("base64"),
        }),
      });
      assert.equal(upload.status, 200);
      const uploaded = (await upload.json()) as {
        ok: boolean;
        attachment: { path: string; name: string };
      };
      assert.equal(uploaded.ok, true);
      assert.equal(uploaded.attachment.name, "report.txt");
      assert.equal(await readFile(uploaded.attachment.path, "utf8"), "uploaded");

      const pathResponse = await fetch(`${launched.url}/api/attachments/path`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "notes.txt" }),
      });
      assert.equal(pathResponse.status, 200);
      const pathAttachment = (await pathResponse.json()) as {
        ok: boolean;
        attachment: { path: string };
      };
      assert.equal(pathAttachment.ok, true);
      assert.equal(await readFile(pathAttachment.attachment.path, "utf8"), "hello");
    } finally {
      await launched.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
