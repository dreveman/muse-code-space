// Google OAuth and REST client. Provider credentials never leave the pilot
// after setup, and provider error bodies are never returned or logged.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { Agent, request as httpsRequest } from "node:https";
import { dirname } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { proxyForHost, resolveGithubCa } from "./githubAppSetup.mjs";

export const GOOGLE_REDIRECT_URI = "https://github.com/dreveman/muse-code-space";
export const GOOGLE_SCOPES = ["drive", "documents", "presentations"].map((s) => `https://www.googleapis.com/auth/${s}`);
export const GOOGLE_NOT_CONNECTED = "Google is not connected. Connect Google from the Code Space Welcome page.";
const RECONNECT = "Google needs to be reconnected. Reconnect Google from the Code Space Welcome page.";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const DOCS = "https://docs.googleapis.com/v1/documents";
const SLIDES = "https://slides.googleapis.com/v1/presentations";
const GOOGLE_MIME = "application/vnd.google-apps.";
const FILE_FIELDS = "id,name,mimeType,modifiedTime,webViewLink";
const SETUP_TTL = 10 * 60_000;
const REFRESH_SLACK = 60_000;
const TIMEOUT = 15_000;
export const GOOGLE_READ_LIMIT = 128 * 1024;
const WRITE_LIMIT = 1024 * 1024;
const JSON_LIMIT = 10 * 1024 * 1024;
const REDIRECT = new URL(GOOGLE_REDIRECT_URI);

// Injectable request(method, url, {headers, body, maxBytes?}). Let Node parse
// HTTP framing, and stop collecting media/export data as soon as it exceeds the cap.
function defaultGoogleRequest({ env = process.env, brokerCaFile } = {}) {
  return (method, url, { headers = {}, body = null, maxBytes } = {}) => new Promise((resolve, reject) => {
    const { hostname, port = "" } = new URL(url);
    const target = `${hostname}:${port || 443}`;
    const proxy = proxyForHost(env, hostname);
    const ca = resolveGithubCa(env, brokerCaFile);
    const agent = new Agent({ ca });
    const signal = AbortSignal.timeout(TIMEOUT);
    if (proxy) {
      agent.createConnection = (_options, callback) => {
        const send = proxy.protocol === "https:" ? httpsRequest : httpRequest;
        const tunnel = send({
          hostname: proxy.hostname, port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
          ...(proxy.protocol === "https:" ? { ca } : {}), method: "CONNECT", path: target, signal,
          headers: { host: target, ...(proxy.username ? { "proxy-authorization": `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}` } : {}) },
        });
        tunnel.once("error", callback);
        tunnel.once("connect", (res, socket, head) => {
          if (res.statusCode !== 200) {
            socket.destroy();
            callback(new Error("Google proxy CONNECT failed"));
            return;
          }
          if (head.length) socket.unshift(head);
          callback(null, tlsConnect({ socket, servername: hostname, ca }));
        });
        tunnel.end();
      };
    }
    const req = httpsRequest(url, {
      agent, signal, method, headers: {
        "user-agent": "code-space-pilot", ...headers,
        ...(body === null ? {} : { "content-length": Buffer.byteLength(body) }),
      },
    }, (res) => {
      const parts = [];
      let length = 0;
      const limit = maxBytes ?? JSON_LIMIT;
      const finish = (truncated) => {
        const bytes = Buffer.concat(parts);
        const status = res.statusCode;
        if (maxBytes !== undefined) resolve({ status, body: bytes, truncated });
        else if (truncated) reject(new Error("Google response is too large"));
        else {
          let json = null;
          try { json = JSON.parse(bytes.toString("utf8")); } catch { /* non-JSON provider response */ }
          resolve({ status, json });
        }
      };
      res.on("error", reject);
      res.on("data", (chunk) => {
        const remaining = limit - length;
        parts.push(chunk.subarray(0, remaining));
        length += chunk.length;
        if (length > limit) {
          finish(true);
          res.destroy();
        }
      });
      res.on("end", () => finish(false));
    });
    req.on("error", reject);
    req.on("close", () => agent.destroy());
    req.end(body);
  });
}

const isOk = (status) => status >= 200 && status < 300;
const nonempty = (value) => typeof value === "string" && value.length > 0;
const clean = (value) => typeof value === "string" ? value.trim() : "";
const urlWith = (url, params) => `${url}?${new URLSearchParams(params)}`;
const idPattern = /^[A-Za-z0-9_-]{1,256}$/;
const mimePattern = /^[a-z0-9][a-z0-9.+_-]*\/[a-z0-9][a-z0-9.+_-]*$/i;
const escapeQuery = (value) => value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
const providerError = (status) => new Error(`Google request failed (HTTP ${status}).`);
class InvalidGrant extends Error {}

function parseCode(value, state) {
  let code = clean(value);
  if (code.length <= 8192 && /^https?:\/\//i.test(code)) {
    let url;
    try { url = new URL(code); } catch { throw new Error("Paste a valid Google completion URL."); }
    if (url.origin !== REDIRECT.origin || url.pathname !== REDIRECT.pathname || url.username || url.password || url.hash) {
      throw new Error("Paste the completion URL from the configured Google redirect URI.");
    }
    if (url.searchParams.has("error")) throw new Error("Google authorization was not granted. Start the connection again.");
    if (url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== state) {
      throw new Error("The Google completion URL does not match this setup. Start the connection again.");
    }
    code = url.searchParams.getAll("code").length === 1 ? url.searchParams.get("code") : "";
  }
  if (!/^[A-Za-z0-9._~/-]{1,4096}$/.test(code)) throw new Error("Paste the Google authorization code or full completion URL.");
  return code;
}

function objectArg(value, allowed, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error(`${label} contains an unexpected field.`);
}

function textArg(value, label, { max = WRITE_LIMIT, allowEmpty = false, trim = false } = {}) {
  if (typeof value !== "string" || (!allowEmpty && !value.trim()) || Buffer.byteLength(value) > max) {
    throw new Error(`${label} must be ${allowEmpty ? "" : "non-empty "}text of at most ${max} bytes.`);
  }
  return trim ? value.trim() : value;
}

function idArg(value, label) {
  if (typeof value !== "string" || !idPattern.test(value)) throw new Error(`${label} must be a valid Google ID.`);
  return value;
}

function mimeArg(value) {
  if (typeof value !== "string" || value.length > 200 || !mimePattern.test(value)) throw new Error("mime_type must be a valid MIME type without parameters.");
  return value;
}

function textResult(value, format, alreadyTruncated = false) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value ?? "");
  const truncated = alreadyTruncated || bytes.length > GOOGLE_READ_LIMIT;
  // Streaming decode drops only an incomplete UTF-8 character at the cap.
  const text = new TextDecoder().decode(bytes.subarray(0, GOOGLE_READ_LIMIT), { stream: truncated });
  return { text, format, truncated };
}

function presentationText(presentation) {
  const fromText = (text) => (text?.textElements ?? []).map((element) => element.textRun?.content ?? "").join("").trimEnd();
  const fromElement = (element) => [
    fromText(element.shape?.text),
    ...(element.table?.tableRows ?? []).map((row) => (row.tableCells ?? []).map((cell) => fromText(cell.text)).join("\t")),
    ...(element.elementGroup?.children ?? []).flatMap(fromElement),
    element.wordArt?.renderedText,
  ].filter(Boolean);
  return (presentation?.slides ?? []).map((slide, i) =>
    [`Slide ${i + 1}`, ...(slide.pageElements ?? []).flatMap(fromElement)].join("\n"),
  ).join("\n\n");
}

export function createGoogleClient(deps = {}) {
  const { configFile, now = Date.now, randomBytes: random = randomBytes } = deps;
  if (!configFile) throw new Error("createGoogleClient needs a configFile");
  const transport = deps.request ?? defaultGoogleRequest(deps);
  const pendingSetups = new Map();
  let cachedToken = null;
  let needsReconnect = false;
  let refresh = null;
  let generation = 0;

  function readConfig() {
    try {
      const { client_id, client_secret, refresh_token } = JSON.parse(readFileSync(configFile, "utf8"));
      if ([client_id, client_secret, refresh_token].every(nonempty)) return { client_id, client_secret, refresh_token };
    } catch { /* missing or malformed config */ }
    return null;
  }

  function writeConfig(config) {
    const temporary = `${configFile}.${randomBytes(12).toString("hex")}.tmp`;
    try {
      mkdirSync(dirname(configFile), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      chmodSync(temporary, 0o600);
      renameSync(temporary, configFile);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  async function request(method, url, options) {
    try { return await transport(method, url, options); }
    catch { throw new Error("Could not reach Google or read its response. Try again."); }
  }

  async function tokenRequest(form) {
    const { status, json } = await request("POST", TOKEN_URL, {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
    if (!isOk(status)) {
      if (json?.error === "invalid_grant") throw new InvalidGrant("Google rejected the authorization code. Start the connection again.");
      if (json?.error === "invalid_client") throw new Error("Google rejected the OAuth client credentials. Check the client ID and secret.");
      throw providerError(status);
    }
    if (!nonempty(json?.access_token) || !/^[\x21-\x7e]+$/.test(json.access_token) || !Number.isFinite(json.expires_in) || json.expires_in <= 0) {
      throw new Error("Google did not return a valid access token and expiry.");
    }
    return json;
  }

  function cache(json) {
    cachedToken = { value: json.access_token, expiresAt: now() + json.expires_in * 1000 };
    return cachedToken;
  }

  async function accessToken() {
    const config = readConfig();
    if (!config) throw new Error(GOOGLE_NOT_CONNECTED);
    if (needsReconnect) throw new Error(RECONNECT);
    if (cachedToken && cachedToken.expiresAt - now() > REFRESH_SLACK) return cachedToken;
    if (refresh) return refresh;
    const current = generation;
    refresh = (async () => {
      try {
        const json = await tokenRequest({ grant_type: "refresh_token", ...config });
        if (generation !== current) throw new Error("The Google connection changed. Try again.");
        if (nonempty(json.refresh_token) && json.refresh_token !== config.refresh_token) {
          writeConfig({ ...config, refresh_token: json.refresh_token });
        }
        return cache(json);
      } catch (error) {
        if (!(error instanceof InvalidGrant) || generation !== current) throw error;
        needsReconnect = true;
        cachedToken = null;
        throw new Error(RECONNECT);
      } finally {
        if (generation === current) refresh = null;
      }
    })();
    return refresh;
  }

  async function api(method, url, { json, body = json === undefined ? null : JSON.stringify(json), contentType = "application/json", maxBytes, current = generation } = {}) {
    if (generation !== current) throw new Error("The Google connection changed. Try again.");
    const send = (token) => {
      if (generation !== current) throw new Error("The Google connection changed. Try again.");
      return request(method, url, {
        headers: { authorization: `Bearer ${token.value}`, ...(body !== null ? { "content-type": contentType } : {}) },
        body,
        ...(maxBytes === undefined ? {} : { maxBytes }),
      });
    };
    const token = await accessToken();
    let res = await send(token);
    if (res.status === 401) {
      if (generation !== current) throw new Error("The Google connection changed. Try again.");
      if (cachedToken === token) cachedToken = null;
      res = await send(await accessToken());
    }
    return res;
  }

  async function checked(method, url, options) {
    const res = await api(method, url, options);
    if (!isOk(res.status)) throw providerError(res.status);
    return res;
  }

  return {
    isConnected: () => Boolean(readConfig()),

    async status() {
      if (readConfig()) {
        try { await accessToken(); } catch { /* transient failure does not remove a connection */ }
      }
      const configured = Boolean(readConfig());
      return { connected: configured && !needsReconnect, reconnect_needed: configured && needsReconnect };
    },

    async startSetup({ clientId, clientSecret } = {}) {
      const client_id = clean(clientId);
      const client_secret = clean(clientSecret);
      if (!/^[A-Za-z0-9._-]{1,200}$/.test(client_id)) throw new Error("Enter the Client ID from your Google Cloud OAuth client.");
      if (!/^[A-Za-z0-9._~-]{1,512}$/.test(client_secret)) throw new Error("Enter the Client Secret from your Google Cloud OAuth client.");
      for (const [key, value] of pendingSetups) if (value.expiresAt <= now()) pendingSetups.delete(key);
      if (pendingSetups.size >= 32) pendingSetups.delete(pendingSetups.keys().next().value);
      const verifier = Buffer.from(random(32)).toString("base64url");
      const state = Buffer.from(random(16)).toString("base64url");
      pendingSetups.set(state, { client_id, client_secret, verifier, expiresAt: now() + SETUP_TTL });
      return { state, auth_url: urlWith("https://accounts.google.com/o/oauth2/v2/auth", {
        response_type: "code", client_id, redirect_uri: GOOGLE_REDIRECT_URI, scope: GOOGLE_SCOPES.join(" "), state,
        code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        access_type: "offline", prompt: "consent",
      }) };
    },

    async completeSetup({ code, state } = {}) {
      if (typeof state !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(state)) throw new Error("Missing or invalid setup state — start the Google connection again.");
      const authorizationCode = parseCode(code, state);
      const pending = pendingSetups.get(state);
      pendingSetups.delete(state);
      if (!pending || pending.expiresAt <= now()) throw new Error("That setup link is unknown or expired — start the Google connection again.");
      const current = generation;
      const { client_id, client_secret, verifier } = pending;
      const json = await tokenRequest({ grant_type: "authorization_code", code: authorizationCode, redirect_uri: GOOGLE_REDIRECT_URI,
        client_id, client_secret, code_verifier: verifier });
      if (!nonempty(json.refresh_token)) throw new Error("Google did not return a refresh token — nothing was written. Start the connection again.");
      if (typeof json.scope === "string" && !GOOGLE_SCOPES.every((scope) => json.scope.split(/\s+/).includes(scope))) {
        throw new Error("Google did not grant all Drive, Docs and Slides permissions. Start the connection again and approve all three.");
      }
      if (generation !== current) throw new Error("The Google connection changed. Start the connection again.");
      writeConfig({ client_id, client_secret, refresh_token: json.refresh_token });
      generation++;
      needsReconnect = false;
      refresh = null;
      pendingSetups.clear();
      cache(json);
      return { connected: true };
    },

    disconnect() {
      rmSync(configFile, { force: true });
      generation++;
      cachedToken = refresh = null;
      needsReconnect = false;
      pendingSetups.clear();
      return { connected: false };
    },

    async search(args) {
      objectArg(args, ["query", "mime_type", "limit"], "drive_search arguments");
      const phrase = textArg(args.query, "query", { max: 1024, trim: true });
      if (/[\x00-\x1f\x7f]/.test(phrase)) throw new Error("query must be a single line of search text.");
      const query = escapeQuery(phrase);
      const mime = args.mime_type === undefined ? null : mimeArg(args.mime_type);
      const limit = args.limit === undefined ? 20 : args.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be an integer from 1 to 100.");
      const q = `trashed = false and (name contains '${query}' or fullText contains '${query}')${mime ? ` and mimeType = '${mime}'` : ""}`;
      const files = [];
      const current = generation;
      const seen = new Set();
      let pageToken;
      do {
        seen.add(pageToken);
        const { json } = await checked("GET", urlWith(DRIVE, { q, pageSize: limit - files.length, orderBy: "modifiedTime desc",
          fields: `nextPageToken,files(${FILE_FIELDS})`, ...(pageToken ? { pageToken } : {}) }), { current });
        files.push(...(json?.files ?? []).map(({ id, name, mimeType, modifiedTime, webViewLink }) => ({ id, name, mimeType, modifiedTime, webViewLink })));
        pageToken = json?.nextPageToken;
      } while (pageToken && !seen.has(pageToken) && seen.size < 100 && files.length < limit);
      return files.slice(0, limit);
    },

    async read(args) {
      objectArg(args, ["file_id"], "drive_read arguments");
      const id = idArg(args.file_id, "file_id");
      const file = `${DRIVE}/${id}`;
      const current = generation;
      const { json } = await checked("GET", urlWith(file, { fields: "mimeType", supportsAllDrives: true }), { current });
      const mime = json?.mimeType ?? "";
      if (mime === `${GOOGLE_MIME}presentation`) {
        // Drive's Slides export formats are binary. Read the native text instead.
        const { json } = await checked("GET", urlWith(`${SLIDES}/${id}`, { fields: "slides(pageElements)" }), { current });
        return textResult(presentationText(json), "Slides text");
      }
      if (mime === `${GOOGLE_MIME}document` || mime === `${GOOGLE_MIME}spreadsheet`) {
        const doc = mime === `${GOOGLE_MIME}document`;
        const download = (mimeType) => api("GET", urlWith(`${file}/export`, { mimeType }), { maxBytes: GOOGLE_READ_LIMIT, current });
        let format = doc ? "Markdown" : "CSV (first sheet)";
        let res = await download(doc ? "text/markdown" : "text/csv");
        if (doc && [400, 403].includes(res.status)) {
          res = await download("text/plain");
          format = "Plain text";
        }
        if (!isOk(res.status)) throw providerError(res.status);
        return textResult(res.body, format, res.truncated);
      }
      if (!/^text\//i.test(mime) && !/^application\/(?:json|xml|[^/;]+\+(?:json|xml))(?:;|$)/i.test(mime)) {
        throw new Error("This Drive file is not a Google Doc, Sheet, Slide deck or downloadable text file.");
      }
      const res = await checked("GET", urlWith(file, { alt: "media", supportsAllDrives: true }), { maxBytes: GOOGLE_READ_LIMIT, current });
      return textResult(res.body, mime, res.truncated);
    },

    async upload(args) {
      objectArg(args, ["name", "content", "mime_type", "folder_id"], "drive_upload arguments");
      const name = textArg(args.name, "name", { max: 1024, trim: true });
      const content = textArg(args.content, "content", { allowEmpty: true });
      const mimeType = args.mime_type === undefined ? "text/plain" : mimeArg(args.mime_type);
      if (mimeType.toLowerCase().startsWith(GOOGLE_MIME)) throw new Error("Use docs_create or slides_create to create native Google files.");
      const parents = args.folder_id === undefined ? {} : { parents: [idArg(args.folder_id, "folder_id")] };
      const boundary = `code-space-${randomBytes(24).toString("hex")}`;
      const body = [`--${boundary}`, "Content-Type: application/json; charset=UTF-8", "", JSON.stringify({ name, mimeType, ...parents }),
        `--${boundary}`, `Content-Type: ${mimeType}`, "", content, `--${boundary}--`, ""].join("\r\n");
      const { json } = await checked("POST", urlWith("https://www.googleapis.com/upload/drive/v3/files", {
        uploadType: "multipart", fields: "id,webViewLink", supportsAllDrives: true,
      }), { contentType: `multipart/related; boundary=${boundary}`, body });
      return { id: idArg(json?.id, "Uploaded file ID"), webViewLink: json.webViewLink ?? null };
    },

    async createDoc(args) {
      objectArg(args, ["title", "content"], "docs_create arguments");
      const title = textArg(args.title, "title", { max: 1024, trim: true });
      const content = textArg(args.content, "content", { allowEmpty: true });
      const current = generation;
      const { json } = await checked("POST", DOCS, { json: { title }, current });
      const id = idArg(json?.documentId, "Created document ID");
      const link = `https://docs.google.com/document/d/${id}/edit`;
      if (content) {
        try {
          await checked("POST", `${DOCS}/${id}:batchUpdate`, { json: { requests: [{ insertText: { location: { index: 1 }, text: content } }] }, current });
        } catch (error) {
          throw new Error(`Created ${link}, but could not insert the content: ${error.message}`);
        }
      }
      return { id, link };
    },

    async appendDoc(args) {
      objectArg(args, ["document_id", "text"], "docs_append arguments");
      const id = idArg(args.document_id, "document_id");
      const text = textArg(args.text, "text");
      await checked("POST", `${DOCS}/${id}:batchUpdate`, { json: { requests: [{ insertText: { endOfSegmentLocation: {}, text } }] } });
      return { id, link: `https://docs.google.com/document/d/${id}/edit` };
    },

    async createSlides(args) {
      objectArg(args, ["title", "slides"], "slides_create arguments");
      const title = textArg(args.title, "title", { max: 1024, trim: true });
      if (!Array.isArray(args.slides) || args.slides.length > 50) throw new Error("slides must be an array of at most 50 slides.");
      const slides = Array.from(args.slides, (slide, i) => {
        objectArg(slide, ["title", "body"], `slides[${i}]`);
        return { title: textArg(slide.title, `slides[${i}].title`, { max: 1024, trim: true }),
          body: textArg(slide.body, `slides[${i}].body`, { max: 16_384, allowEmpty: true }) };
      });
      const current = generation;
      const { json } = await checked("POST", SLIDES, { json: { title }, current });
      const id = idArg(json?.presentationId, "Created presentation ID");
      const link = `https://docs.google.com/presentation/d/${id}/edit`;
      const prefix = `cs_${randomBytes(8).toString("hex")}`;
      const requests = [{ title, body: null }, ...slides].flatMap((slide, i) => {
        const objectId = `${prefix}_${i}`;
        const titleId = `${objectId}_title`;
        const bodyId = `${objectId}_body`;
        return [
          { createSlide: { objectId, slideLayoutReference: { predefinedLayout: i === 0 ? "TITLE" : "TITLE_AND_BODY" }, placeholderIdMappings: [
            { layoutPlaceholder: { type: i === 0 ? "CENTERED_TITLE" : "TITLE", index: 0 }, objectId: titleId },
            ...(i === 0 ? [] : [{ layoutPlaceholder: { type: "BODY", index: 0 }, objectId: bodyId }]),
          ] } },
          { insertText: { objectId: titleId, text: slide.title } },
          ...(slide.body ? [{ insertText: { objectId: bodyId, text: slide.body } }] : []),
        ];
      });
      // If the provider creates a starter slide, remove it after adding ours.
      for (const slide of json.slides ?? []) if (slide.objectId) requests.push({ deleteObject: { objectId: slide.objectId } });
      try {
        await checked("POST", `${SLIDES}/${id}:batchUpdate`, { json: { requests }, current });
      } catch (error) {
        throw new Error(`Created ${link}, but could not build its slides: ${error.message}`);
      }
      return { id, link };
    },
  };
}
