import assert from "node:assert/strict";
import { test } from "node:test";
import { storage } from "../dist/cloudflare/R2Workspace.js";
import { promptMedia, documentLimit } from "../dist/internal/Files.js";
import { attachment } from "../dist/Workspace.js";

test("a scan stays accessible by path without reading it into the host", async () => {
  const path = "/workspace/uploads/scan.pdf";
  const size = 20 * 1024 ** 2;
  const fs = {
    stat: async () => ({ kind: "file", size }),
    read: async () => assert.fail("read oversized document"),
  };
  assert.deepEqual(await promptMedia(fs, [path], { documentBytes: 2 * 1024 ** 2 }), {
    images: [],
    files: [],
    paths: [path],
  });
  const file = { mediaType: "application/pdf", fileName: "scan.pdf", data: new Uint8Array(size) };
  assert.deepEqual(attachment(file, 0, 0, "claude"), { kind: "path", name: "scan.pdf" });
});

test("inline PDF bytes respect the harness parser and the wire API", () => {
  assert.equal(documentLimit("claude", "gpt-5"), 10 * 1024 ** 2);
  assert.equal(documentLimit("codex", "claude-sonnet-4-6"), 10 * 1024 ** 2);
  assert.equal(documentLimit("codex", "gpt-5"), 20 * 1024 ** 2);
  assert.equal(documentLimit("codex", "@cf/example"), 0);
});

test("a lower workspace limit rejects an upload before any bucket write", async () => {
  const fs = storage({}, "session", 5);
  const request = new Request("https://agent/files", {
    method: "POST",
    body: "%PDF-1",
    headers: { "content-length": "6" },
  });
  assert.equal((await fs.upload(request, { name: "plan.pdf" })).status, 413);
});
