// Run: node --test pilot/google.test.mjs (no live Google calls).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGoogleClient, GOOGLE_READ_LIMIT, GOOGLE_REDIRECT_URI, GOOGLE_SCOPES } from "./google.mjs";
import { createGoogleToolset, GOOGLE_TOOLS } from "./googleTools.mjs";
import { handleMcpRequest } from "./mcp.mjs";

const credentials = { clientId: "fake-client.apps.googleusercontent.com", clientSecret: "fake-secret" };
const token = { access_token: "test-access", refresh_token: "test-refresh", expires_in: 3600 };
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const verifierForTest = () => Buffer.alloc(32, 7).toString("base64url");
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const DOCS = "https://docs.googleapis.com/v1/documents";
const SLIDES = "https://slides.googleapis.com/v1/presentations";
const mcp = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
const ok = (json) => ({ status: 200, json });

function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), "google-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configFile = join(dir, "google.json");
  const calls = [];
  const replies = [];
  let currentTime = 0;
  const client = createGoogleClient({ configFile, now: () => currentTime, randomBytes: (n) => Buffer.alloc(n, 7),
    request: async (method, url, options) => {
      const call = { method, url: new URL(url), ...options };
      calls.push(call);
      const reply = replies.shift();
      assert.ok(reply, `unplanned request to ${method} ${call.url.pathname}`);
      return typeof reply === "function" ? reply(call) : reply;
    },
  });
  const deps = { google: createGoogleToolset(client), agentForToken: () => ({}) };
  const tools = (name, args) => handleMcpRequest("agent", mcp(1, "tools/call", { name, arguments: args }), deps).then((r) => r.result);
  const result = async (name, args) => {
    const out = await tools(name, args);
    assert.equal(out.isError, undefined, out.content[0].text);
    return out.content[0].text;
  };
  return { dir, configFile, calls, replies, client, tools, result, deps,
    advance: (ms) => { currentTime += ms; },
    async connect() {
      const { state } = await client.startSetup(credentials);
      replies.push(ok(token));
      await client.completeSetup({ code: "4/test-code", state });
      calls.length = 0;
    },
  };
}

test("setup params use Google OAuth, S256, explicit scopes and offline consent without disk writes", async (t) => {
  const h = harness(t);
  const { auth_url, state, ...other } = await h.client.startSetup(credentials);
  const url = new URL(auth_url);
  const verifier = verifierForTest();
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    response_type: "code", client_id: credentials.clientId, redirect_uri: "https://github.com/dreveman/muse-code-space",
    scope: ["drive", "documents", "presentations"].map((s) => `https://www.googleapis.com/auth/${s}`).join(" "),
    state, code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    access_type: "offline", prompt: "consent",
  });
  assert.deepEqual(other, {});
  assert.equal(h.calls.length, 0);
  assert.deepEqual(readdirSync(h.dir), []);
});

test("complete setup exchanges a full redirect URL and writes only confirmed credentials at 0600", async (t) => {
  const h = harness(t);
  const { state } = await h.client.startSetup(credentials);
  h.replies.push((call) => {
    assert.deepEqual(readdirSync(h.dir), []);
    assert.equal(call.method, "POST");
    assert.equal(call.url.href, TOKEN_URL);
    assert.equal(call.headers["content-type"], "application/x-www-form-urlencoded");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(call.body)), {
      grant_type: "authorization_code", code: "4/test-code", redirect_uri: GOOGLE_REDIRECT_URI,
      client_id: credentials.clientId, client_secret: credentials.clientSecret, code_verifier: verifierForTest(),
    });
    return ok({ ...token, scope: GOOGLE_SCOPES.join(" ") });
  });
  const code = `${GOOGLE_REDIRECT_URI}?code=4%2Ftest-code&state=${state}`;
  assert.deepEqual(await h.client.completeSetup({ state, code }), { connected: true });
  assert.deepEqual(readdirSync(h.dir), ["google.json"]);
  assert.equal(statSync(h.configFile).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(h.configFile, "utf8")), {
    client_id: credentials.clientId, client_secret: credentials.clientSecret, refresh_token: token.refresh_token,
  });
  assert.deepEqual(await h.client.status(), { connected: true, reconnect_needed: false });
  await assert.rejects(h.client.completeSetup({ state, code }), /unknown or expired/);
  assert.equal(h.calls.length, 1);
});

test("exchange failure, missing refresh token and partial grant never persist config", async (t) => {
  const h = harness(t);
  for (const [reply, error] of [
    [{ status: 400, json: { error: "invalid_grant", error_description: "never echo this" } }, /^Error: Google rejected the authorization code/],
    [ok({ access_token: "test-access", expires_in: 3600 }), /did not return a refresh token/],
    [ok({ ...token, scope: GOOGLE_SCOPES[0] }), /did not grant all/],
  ]) {
    const { state } = await h.client.startSetup(credentials);
    h.replies.push(reply);
    await assert.rejects(h.client.completeSetup({ code: "test-code", state }), error);
    assert.deepEqual(readdirSync(h.dir), []);
  }
});

test("malformed setup inputs and expired states fail before a request or write", async (t) => {
  const h = harness(t);
  await assert.rejects(h.client.startSetup({ ...credentials, clientId: "bad client" }), /Client ID/);
  await assert.rejects(h.client.startSetup({ ...credentials, clientSecret: "secret\nheader" }), /Client Secret/);
  const { state } = await h.client.startSetup(credentials);
  for (const [code, error] of [
    ["", /authorization code/], ["code with space", /authorization code/],
    ["https://example.test/?code=c", /configured Google redirect/],
    [`${GOOGLE_REDIRECT_URI}?code=c&state=other`, /does not match/],
    [`${GOOGLE_REDIRECT_URI}?code=c&code=d&state=${state}`, /authorization code/],
    [`${GOOGLE_REDIRECT_URI}?error=access_denied&state=${state}`, /not granted/],
  ]) await assert.rejects(h.client.completeSetup({ state, code }), error);
  await assert.rejects(h.client.completeSetup({ state: "", code: "test-code" }), /invalid setup state/);
  h.advance(10 * 60_000);
  await assert.rejects(h.client.completeSetup({ state, code: "test-code" }), /unknown or expired/);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(readdirSync(h.dir), []);
});

test("refresh ahead of expiry, share refresh, retry one API 401 and latch invalid_grant until reconnect", async (t) => {
  const h = harness(t);
  await h.connect();
  h.advance(3540_000);
  h.replies.push(ok({ access_token: "new-access", expires_in: 3600 }));
  await Promise.all([h.client.status(), h.client.status()]);
  const [refresh] = h.calls;
  assert.equal(refresh.url.href, TOKEN_URL);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(refresh.body)), {
    grant_type: "refresh_token", client_id: credentials.clientId, client_secret: credentials.clientSecret, refresh_token: token.refresh_token,
  });
  h.replies.push({ status: 401 }, ok({ access_token: "retried-access", expires_in: 3600 }), ok({ files: [] }));
  assert.deepEqual(await h.client.search({ query: "test" }), []);
  assert.deepEqual(h.calls.slice(1).map((c) => c.headers.authorization), ["Bearer new-access", undefined, "Bearer retried-access"]);
  h.advance(3600_000);
  h.replies.push({ status: 400, json: { error: "invalid_grant" } });
  assert.deepEqual(await h.client.status(), { connected: false, reconnect_needed: true });
  assert.deepEqual(await h.client.status(), { connected: false, reconnect_needed: true });
  assert.match((await h.tools("drive_search", { query: "test" })).content[0].text, /Reconnect Google from the Code Space Welcome page/);
  assert.equal(h.calls.length, 5);
  assert.deepEqual(readdirSync(h.dir), ["google.json"]);
  assert.doesNotMatch(readFileSync(h.configFile, "utf8"), /access/);
  await h.connect();
  assert.deepEqual(await h.client.status(), { connected: true, reconnect_needed: false });
  h.client.disconnect();
  assert.equal(existsSync(h.configFile), false);
  assert.deepEqual(await h.client.status(), { connected: false, reconnect_needed: false });
});

test("all six companion tools are advertised, and fail clearly when disconnected", async (t) => {
  const h = harness(t);
  const list = await handleMcpRequest("agent", mcp(1, "tools/list"), h.deps);
  assert.deepEqual(list.result.tools.filter((tool) => /^(drive|docs|slides)_/.test(tool.name)), GOOGLE_TOOLS);
  assert.equal(GOOGLE_TOOLS.length, 6);
  for (const { name } of GOOGLE_TOOLS) {
    const result = await h.tools(name, {});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Connect Google from the Code Space Welcome page/);
  }
  assert.equal(h.calls.length, 0);
});

test("every tool validates input before refreshing or sending any API request", async (t) => {
  const h = harness(t);
  await h.connect();
  const original = readFileSync(h.configFile, "utf8");
  h.advance(3600_000);
  for (const [tool, args, error] of [
    ["drive_search", { query: "test", limit: 101 }, /limit/], ["drive_search", { query: "" }, /query/],
    ["drive_read", { file_id: "../bad" }, /file_id/], ["drive_upload", { name: "x", content: "", mime_type: "text/plain\r\n" }, /mime_type/],
    ["drive_upload", { name: "x", content: "", folder_id: "evil/id" }, /folder_id/], ["docs_create", { title: "valid", content: 42 }, /content/],
    ["docs_append", { document_id: "a", text: null }, /text/], ["slides_create", { title: "deck", slides: [{ title: "bad", body: 42 }] }, /slides\[0\].body/],
  ]) {
    const result = await h.tools(tool, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, error);
  }
  assert.equal(h.calls.length, 0);
  assert.equal(readFileSync(h.configFile, "utf8"), original);
});

test("drive_search escapes query literals and maps a bounded, paginated list", async (t) => {
  const h = harness(t);
  await h.connect();
  const file = { id: "a", name: "Alpha", mimeType: "text/plain", modifiedTime: "2026-01-01T00:00:00Z", webViewLink: "https://drive.google.com/open?id=a" };
  h.replies.push(ok({ files: [{ ...file, extras: "ignored" }], nextPageToken: "next" }), ok({ files: [{ ...file, id: "b" }] }));
  assert.deepEqual(JSON.parse(await h.result("drive_search", { query: "o'ne\\il", mime_type: "text/plain", limit: 2 })), [file, { ...file, id: "b" }]);
  const [first, second] = h.calls;
  assert.equal(first.method, "GET");
  assert.equal(first.url.origin + first.url.pathname, DRIVE);
  assert.deepEqual(Object.fromEntries(first.url.searchParams), {
    q: String.raw`trashed = false and (name contains 'o\'ne\\il' or fullText contains 'o\'ne\\il') and mimeType = 'text/plain'`,
    pageSize: "2", orderBy: "modifiedTime desc", fields: "nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink)",
  });
  assert.equal(second.url.searchParams.get("pageToken"), "next");
  assert.equal(second.url.searchParams.get("pageSize"), "1");
});

test("drive_read uses Docs Markdown (plain-text fallback), Sheets CSV and bounded media", async (t) => {
  const h = harness(t);
  await h.connect();
  for (const [mimeType, exportMimes, replies, prefix] of [
    ["application/vnd.google-apps.document", ["text/markdown"], [{ status: 200, body: "# heading" }], "Markdown:\n\n# heading"],
    ["application/vnd.google-apps.document", ["text/markdown", "text/plain"], [{ status: 400 }, { status: 200, body: "fallback" }], "Plain text:\n\nfallback"],
    ["application/vnd.google-apps.spreadsheet", ["text/csv"], [{ status: 200, body: "a,b" }], "CSV (first sheet):\n\na,b"],
    ["text/plain", [], [{ status: 200, body: "x".repeat(GOOGLE_READ_LIMIT - 1) + "🌺" }], "text/plain:\n\nx"],
  ]) {
    h.calls.length = 0;
    h.replies.push(ok({ mimeType }), ...replies);
    const result = await h.result("drive_read", { file_id: "test-id" });
    assert.ok(result.startsWith(prefix));
    assert.equal(h.calls[0].url.href, `${DRIVE}/test-id?fields=mimeType&supportsAllDrives=true`);
    for (const [i, request] of h.calls.slice(1).entries()) {
      assert.equal(request.method, "GET");
      assert.equal(request.maxBytes, GOOGLE_READ_LIMIT);
      if (exportMimes.length) {
        assert.equal(request.url.origin + request.url.pathname, `${DRIVE}/test-id/export`);
        assert.equal(request.url.searchParams.get("mimeType"), exportMimes[i]);
      } else {
        assert.equal(request.url.searchParams.get("alt"), "media");
        assert.match(result, /Truncated at 128 KiB/);
        assert.ok(!result.includes("�"));
      }
    }
  }
});

test("drive_read extracts Shapes, groups and tables from a Slides presentation", async (t) => {
  const h = harness(t);
  await h.connect();
  const text = (content) => ({ textElements: [{ textRun: { content } }] });
  h.replies.push(ok({ mimeType: "application/vnd.google-apps.presentation" }), ok({ slides: [
    { pageElements: [{ shape: { text: text("Title\n") } }, { elementGroup: { children: [{ shape: { text: text("Grouped") } }] } }] },
    { pageElements: [{ table: { tableRows: [{ tableCells: [{ text: text("a") }, { text: text("b") }] }] } }] },
  ] }));
  assert.equal(await h.result("drive_read", { file_id: "deck" }), "Slides text:\n\nSlide 1\nTitle\nGrouped\n\nSlide 2\na\tb");
  assert.equal(h.calls[1].url.origin + h.calls[1].url.pathname, `${SLIDES}/deck`);
  assert.equal(h.calls[1].url.searchParams.get("fields"), "slides(pageElements)");
});

test("drive_upload sends a multipart file and parent and returns the Drive link", async (t) => {
  const h = harness(t);
  await h.connect();
  const file = { id: "file1", webViewLink: "https://drive.google.com/open?id=file1" };
  h.replies.push(ok({ ...file, extra: "ignored" }));
  assert.deepEqual(JSON.parse(await h.result("drive_upload", { name: "notes.md", content: "# Notes\n", mime_type: "text/markdown", folder_id: "folder1" })), file);
  const [call] = h.calls;
  const boundary = call.headers["content-type"].match(/^multipart\/related; boundary=(.+)$/)[1];
  assert.equal(call.method, "POST");
  assert.equal(call.url.origin + call.url.pathname, "https://www.googleapis.com/upload/drive/v3/files");
  assert.equal(call.url.searchParams.get("uploadType"), "multipart");
  assert.equal(call.url.searchParams.get("fields"), "id,webViewLink");
  assert.equal(call.body, `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{"name":"notes.md","mimeType":"text/markdown","parents":["folder1"]}\r\n--${boundary}\r\nContent-Type: text/markdown\r\n\r\n# Notes\n\r\n--${boundary}--\r\n`);
});

test("docs_create inserts at index 1 and docs_append inserts at the end", async (t) => {
  const h = harness(t);
  await h.connect();
  const expected = { id: "doc1", link: "https://docs.google.com/document/d/doc1/edit" };
  h.replies.push(ok({ documentId: "doc1" }), ok({}), ok({}));
  assert.deepEqual(JSON.parse(await h.result("docs_create", { title: "Notes", content: "First" })), expected);
  assert.deepEqual(JSON.parse(await h.result("docs_append", { document_id: "doc1", text: "\nLast" })), expected);
  assert.deepEqual(h.calls.map(({ url, body, method }) => [method, url.href, JSON.parse(body)]), [
    ["POST", DOCS, { title: "Notes" }],
    ["POST", `${DOCS}/doc1:batchUpdate`, { requests: [{ insertText: { location: { index: 1 }, text: "First" } }] }],
    ["POST", `${DOCS}/doc1:batchUpdate`, { requests: [{ insertText: { endOfSegmentLocation: {}, text: "\nLast" } }] }],
  ]);
});

test("slides_create builds a title slide and ordered title-and-body slides, removing the starter slide", async (t) => {
  const h = harness(t);
  await h.connect();
  h.replies.push(ok({ presentationId: "deck1", slides: [{ objectId: "starter" }] }), ok({}));
  assert.deepEqual(JSON.parse(await h.result("slides_create", { title: "Deck", slides: [{ title: "First", body: "Body" }, { title: "Next", body: "" }] })), {
    id: "deck1", link: "https://docs.google.com/presentation/d/deck1/edit",
  });
  const [create, batch] = h.calls;
  assert.deepEqual([create.method, create.url.href, JSON.parse(create.body)], ["POST", SLIDES, { title: "Deck" }]);
  assert.equal(batch.method, "POST");
  assert.equal(batch.url.href, `${SLIDES}/deck1:batchUpdate`);
  const { requests } = JSON.parse(batch.body);
  assert.equal(requests.length, 8);
  const slides = requests.flatMap((r) => r.createSlide ? [r.createSlide] : []);
  assert.deepEqual(slides.map((r) => r.slideLayoutReference.predefinedLayout), ["TITLE", "TITLE_AND_BODY", "TITLE_AND_BODY"]);
  const [[title], [first, body], [next]] = slides.map((r) => r.placeholderIdMappings);
  assert.deepEqual([title, first, body, next].map((mapping) => mapping.layoutPlaceholder.type), ["CENTERED_TITLE", "TITLE", "BODY", "TITLE"]);
  assert.deepEqual(requests.flatMap((r) => r.insertText ? [r.insertText] : []), [
    { objectId: title.objectId, text: "Deck" }, { objectId: first.objectId, text: "First" },
    { objectId: body.objectId, text: "Body" }, { objectId: next.objectId, text: "Next" },
  ]);
  assert.deepEqual(requests.at(-1), { deleteObject: { objectId: "starter" } });
});
