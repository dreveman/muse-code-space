// Code Space pilot: Pi RPC behind the existing localhost HTTP API.
import { PiRpc, piModelId } from "./pi-rpc.mjs";
import { PiSession } from "./pi-session.mjs";
import { createRichInputs } from "./rich-inputs.mjs";
import { buildPromptInput, validatePromptAttachments } from "./promptAttachments.mjs";
import { readVmModelPolicy, readyVmProviders, verifyVmCredential, vmPiArgs, vmProviderForModel } from "./pi-vm-policy.mjs";
import { createServer } from "node:http";
import { get as httpsGet, request as httpsRequest } from "node:https";
import { execFile, spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, unlinkSync, readdirSync, rmSync, renameSync, rmdirSync } from "node:fs";
import { createHash, randomFillSync, randomUUID } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createTerminalManager, handleTerminalRoute, terminalErrorStatus } from "./terminals.mjs";
import { listWorkspaceDirectory, readWorkspaceFile, readWorkspaceImage } from "./files.mjs";
import { handleMcpRequest } from "./mcp.mjs";
import { createGitHubToolset } from "./githubTools.mjs";
import { runGithubAppSetup } from "./githubAppSetup.mjs";
import { createSpotifyClient } from "./spotify.mjs";
import { createGoogleClient } from "./google.mjs";
import { createGoogleToolset } from "./googleTools.mjs";
import { CLONE_MAX_DURATION_MS, CLONE_STALL_TIMEOUT_MS, cloneTimeoutReason, ensureRepoCloned, listGitHubRepos, parseGitCloneProgress, parseRepoInput, searchGitHubRepos } from "./repoSetup.mjs";
import { readGitVcsStatus } from "./vcsSmartlog.mjs";
import {
  createPreviewWsManager,
  discoverWorkspaceListeningPorts,
  isAllowedPreviewPort,
  probeLocalPort,
  proxyPreviewHttpRequest,
} from "./preview.mjs";
import { createPrMonitorRegistry } from "./prMonitor.mjs";
import { validateAssistantAvatar } from "./assistant-avatar.mjs";
import {
  mergeGitIdentityIntoGitconfig,
  parseGitIdentity,
  readGitIdentityFile,
  readGitconfigIdentity,
  writeGitIdentityFile,
} from "./gitIdentity.mjs";

const HOME = process.env.HOME;
const PORT = Number(process.env.MUSE_CODE_SPACE_PILOT_PORT ?? 18791);
const PI_BIN = process.env.MUSE_CODE_SPACE_PI_BIN || "pi";
const STATE_BASE = resolve(process.env.MUSE_CODE_SPACE_PILOT_STATE_DIR ?? HOME + "/workspace/muse-code-space-pilot/state");
const STATE_DIR = join(STATE_BASE, "pi-v1"); // never reopen or replay Muse state
const REGISTRY_PATH = join(STATE_DIR, "sessions.json");
const VM_MODE = process.argv.includes("--vm") || process.env.MUSE_CODE_SPACE_VM_MODE === "1";
const VM_POLICY_PATH = process.env.MUSE_CODE_SPACE_VM_MODEL_POLICY ?? join(dirname(STATE_BASE), "pi-model-policy.json");
const VM_MODEL_ERROR = "No eligible model is available for this companion. Configure an approved VM provider and connect its Secure Vault credential.";
const readVmPolicy = () => readVmModelPolicy(VM_POLICY_PATH, join(dirname(STATE_BASE), "pi-vm-agent"));
const WORKSPACES = process.env.MUSE_CODE_SPACE_WORKSPACES ?? HOME + "/workspace/code";
const MAX_BUFFERED = 500;
const COMPANION_EXTENSION = fileURLToPath(new URL("./pi-companion.ts", import.meta.url));

mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
mkdirSync(WORKSPACES, { recursive: true });

// ---- egress proxy fallback ----
// Agent shells need the VM's egress proxy for git/curl (direct egress fails
// with TLS errors), but the pilot's own environment often lacks it: systemd
// units don't inherit the login shell, and watchdog/direct starts bypass the
// unit's EnvironmentFile. Fill only missing vars — explicit env always wins,
// and hosts without a proxy (e.g. a Mac) simply find no file. Sources in
// priority order: the install-time capture next to the state dir (it carries
// the proxy credentials the relay uses), then the system environment file.
// Values are never logged: proxy URLs may embed credentials.
const PROXY_VARS = ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"];
const PROXY_VAR_SET = new Set(PROXY_VARS);

function parseProxyAssignments(text) {
  const out = {};
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m || !PROXY_VAR_SET.has(m[1])) continue;
    let value = m[2].trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    if (value) out[m[1]] = value;
  }
  return out;
}

// Pure merge: `env` plus any proxy vars it lacks, taken from `fileTexts` in
// order (first source wins). Non-proxy vars are never adopted.
function withProxyFallback(env, fileTexts) {
  const out = { ...env };
  for (const text of fileTexts) {
    for (const [key, value] of Object.entries(parseProxyAssignments(text))) {
      if (!out[key]) out[key] = value;
    }
  }
  return out;
}

function applyProxyFallback(target = process.env) {
  const paths = [join(dirname(STATE_BASE), "proxy.env"), "/etc/environment"];
  const texts = [];
  for (const p of paths) {
    try { texts.push(readFileSync(p, "utf8")); } catch { /* no proxy file on this host */ }
  }
  const filled = withProxyFallback(target, texts);
  for (const key of PROXY_VARS) {
    if (filled[key] && !target[key]) target[key] = filled[key];
  }
  return target;
}
applyProxyFallback();

const log = (m, ...a) => console.log(new Date().toISOString(), "[pilot]", m, ...a);

const safeJson = (v) =>
  JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? Number(x) : x));

const wireLog = [];
function wire(entry) {
  wireLog.push({ at: new Date().toISOString(), ...entry });
  if (wireLog.length > 500) wireLog.shift();
}
let bootReady = false;
let shuttingDown = false;
const sessions = new Map();
const sessionCreates = new Map();
const recovering = new Map();
const subscribers = new Map();
const eventLog = new Map();
let eventSeq = 0;
const pendingSeeds = new Map(); // persona handoff only
const unrecovered = new Set();
const resolveEntry = (id) => sessions.get(id);

function loadRegistry() {
  try {
    return JSON.parse(readFileSync(REGISTRY_PATH, "utf8"));
  } catch {
    return {};
  }
}
function saveRegistry() {
  const obj = loadRegistry();
  for (const { meta, logId, ready } of sessions.values()) if (ready) obj[logId] = meta;
  writeRegistry(obj);
}
function writeRegistry(registry) {
  const temp = REGISTRY_PATH + ".tmp";
  writeFileSync(temp, JSON.stringify(registry, null, 2), { mode: 0o600 });
  renameSync(temp, REGISTRY_PATH);
}
const eventPath = (id) => `${STATE_DIR}/events-${id}.jsonl`;
const appendCounts = new Map(); // sessionId -> appends since last compaction

function loadEventLog(sessionId) {
  const buf = [];
  try {
    for (const line of readFileSync(eventPath(sessionId), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        buf.push(ev);
        if (typeof ev.seq === "number" && ev.seq > eventSeq) eventSeq = ev.seq;
      } catch { /* skip corrupt line */ }
    }
  } catch { /* no log yet */ }
  while (buf.length > MAX_BUFFERED) buf.shift();
  return buf;
}

function broadcast(sessionId, event) {
  const buf = eventLog.get(sessionId) ?? [];
  const row = { ...event, seq: ++eventSeq, at: new Date().toISOString() };
  buf.push(row);
  while (buf.length > MAX_BUFFERED) buf.shift();
  eventLog.set(sessionId, buf);
  // Persist every event so a pilot crash loses nothing the worker hasn't polled.
  try {
    appendFileSync(eventPath(sessionId), safeJson(row) + "\n");
    const n = (appendCounts.get(sessionId) ?? 0) + 1;
    appendCounts.set(sessionId, n);
    if (n % 500 === 0) {
      // Compact: rewrite from the in-memory (capped) buffer.
      writeFileSync(eventPath(sessionId), buf.map((e) => safeJson(e)).join("\n") + "\n");
    }
  } catch (e) {
    log("event persist failed:", String(e).slice(0, 120));
  }
  const subs = subscribers.get(sessionId);
  if (!subs) return;
  const line = `data: ${safeJson(row)}\n\n`;
  for (const res of subs) {
    try { res.write(line); } catch { /* drop on flush */ }
  }
}

// Global commit identity for sessions (gitIdentity.mjs): a JSON file in
// the runtime dir is the source of truth; it is merged into the generated
// gitconfig's [user] section so agent shells and terminals inherit it.
// Without an identity file, a [user] section set by hand in the generated
// gitconfig (e.g. `git config --global` in a session terminal) is kept.
const GIT_IDENTITY_PATH = process.env.MUSE_CODE_SPACE_GIT_IDENTITY_PATH
  ?? join(dirname(STATE_BASE), "git-identity.json");
function syncGitIdentityToGitconfig() {
  const runtime = dirname(STATE_BASE);
  const gitconfig = join(runtime, "gitconfig");
  if (!existsSync(gitconfig)) return;
  try {
    const identity = readGitIdentityFile(GIT_IDENTITY_PATH);
    const current = readFileSync(gitconfig, "utf8");
    const merged = mergeGitIdentityIntoGitconfig(current, identity);
    if (merged !== current) writeFileSync(gitconfig, merged);
  } catch { /* identity sync must never block session startup */ }
}
function effectiveGitIdentity() {
  const fromFile = readGitIdentityFile(GIT_IDENTITY_PATH);
  if (fromFile) return fromFile;
  const gitconfig = join(dirname(STATE_BASE), "gitconfig");
  try {
    if (existsSync(gitconfig)) {
      const parsed = readGitconfigIdentity(readFileSync(gitconfig, "utf8"));
      if (parsed) return parsed;
    }
    if (useDirectGhCli() && HOME && existsSync(join(HOME, ".gitconfig"))) {
      return readGitconfigIdentity(readFileSync(join(HOME, ".gitconfig"), "utf8"));
    }
    return null;
  } catch { return null; }
}

// GitHub broker wiring for spawned sessions only (install.sh generates the
// files in the runtime dir; the host's own ~/.gitconfig is never touched).
// Sessions get the broker gitconfig (insteadOf rewrite + sentinel), a scoped
// gh config (api_host -> broker), and a CA bundle that trusts the broker's
// loopback cert alongside the system roots. Absent files (broker not
// installed) mean no wiring — sessions behave exactly as before.
function githubSessionEnv() {
  const runtime = dirname(STATE_BASE);
  const gitconfig = join(runtime, "gitconfig");
  if (!existsSync(gitconfig)) return {};
  const env = { GIT_CONFIG_GLOBAL: gitconfig, GIT_TERMINAL_PROMPT: "0" };
  const ghConfig = join(runtime, "gh-config");
  if (existsSync(ghConfig)) env.GH_CONFIG_DIR = ghConfig;
  const caBundle = join(runtime, "github-broker-ca.pem");
  if (existsSync(caBundle)) env.SSL_CERT_FILE = caBundle;
  // GIT_SSL_CAINFO overrides the gitconfig's broker-scoped sslCAInfo, and
  // login profiles on this host set it to the egress bundle (which lacks
  // the broker cert) — pin it to the broker cert for sessions.
  const brokerCert = join(runtime, "github-broker-cert.pem");
  if (existsSync(brokerCert)) env.GIT_SSL_CAINFO = brokerCert;
  return env;
}

function piEnv(extra = {}) {
  const env = { ...process.env, ...githubSessionEnv(), CODE_SPACE_COMPANION: "1", ...extra };
  // The extension can run this pilot using Pi's bundled Bun. Worker Pi
  // processes must run the agent CLI, not inherit Bun's entry-point mode.
  delete env.BUN_BE_BUN;
  return env;
}

let catalogCache, catalogRequest;
async function catalog() {
  if (catalogCache && Date.now() - catalogCache.at < (VM_MODE ? 5000 : 30_000)) return catalogCache.value;
  if (catalogRequest) return catalogRequest;
  catalogRequest = (async () => {
    const policy = VM_MODE ? await readyVmProviders(readVmPolicy()) : null;
    // A fresh or unprovisioned VM serves an authoritative empty catalog.
    // Do not start Pi or try a provider to see what the network lets through.
    if (policy && !policy.providers.size) return { models: [] };
    const rpc = new PiRpc({ bin: PI_BIN, args: ["--mode", "rpc", "--no-session", "--no-approve", "--no-context-files",
      ...(policy ? vmPiArgs(policy.agentDir) : [])], cwd: STATE_DIR, env: piEnv(), onWire: wire });
    try {
      const timeout = policy ? 5000 : undefined;
      const [{ model }, { models }] = await Promise.all([rpc.command("get_state", {}, timeout), rpc.command("get_available_models", {}, timeout)]);
      const modelsForApp = (models ?? []).filter((m) => piModelId(m) && (!policy || vmProviderForModel(policy, m)))
        .map((m) => ({ modelId: piModelId(m), provider: m.provider,
          displayLabel: (m.name ?? m.id) + " (" + m.provider + ")", isDefault: piModelId(m) === piModelId(model) }));
      modelsForApp.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
      if (policy && modelsForApp.length) modelsForApp[0].isDefault = true;
      const value = { models: modelsForApp };
      catalogCache = { at: Date.now(), value };
      return value;
    } catch (error) {
      // VM catalog failure is not permission to fall back to a cached or
      // ambient model. Avoid logging provider stdout or credentials.
      if (policy) { log("Managed Pi catalog was unavailable"); return { models: [] }; }
      const diagnostic = rpc.diagnostics().trim().split("\n").at(-1);
      throw new Error(error.message + (diagnostic ? " — " + diagnostic : ""));
    } finally { await rpc.close(); }
  })();
  try { return await catalogRequest; } finally { catalogRequest = null; }
}

async function chooseVmModel(requested) {
  const { models } = await catalog();
  return (!requested || requested === "pi-default" ? models.find((m) => m.isDefault) : models.find((m) => m.modelId === requested))?.modelId ?? null;
}

async function authorizeVmModel(agentDir, model) {
  const policy = readVmPolicy();
  const provider = policy.agentDir === agentDir && vmProviderForModel(policy, model);
  if (!provider || !(await verifyVmCredential(provider.credential))) throw new Error(VM_MODEL_ERROR);
}

const validSessionId = (id) => /^[a-zA-Z0-9_-]{1,100}$/.test(id);
const piSessionDir = (id) => join(STATE_DIR, "sessions", id);
const toolOutputPath = (id, itemId) => join(piSessionDir(id), "output", itemId);
function saveOutput(id, refId, text, kind = "output") {
  try {
    if (kind === "tool_patch" && Buffer.byteLength(text) > 2 * 1024 * 1024) return null;
    const data = Buffer.from(text.slice(0, 2 * 1024 * 1024));
    const path = toolOutputPath(id, refId);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, data, { mode: 0o600 });
    const mediaType = kind === "tool_patch" ? "application/json" : "text/plain";
    return { id: refId, byteLen: data.length, availability: "available", mediaType, kind };
  } catch (error) { log("could not persist Pi tool output:", error.code ?? "write failed"); return null; }
}

const richInputs = createRichInputs(broadcast);

async function openSession(id, meta) {
  const vm = VM_MODE ? readVmPolicy() : null;
  if (vm) {
    const modelId = await chooseVmModel(meta.modelId);
    if (!modelId) throw new Error(VM_MODEL_ERROR);
    meta.modelId = modelId;
  }
  const sessionDir = piSessionDir(id);
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const session = new PiSession({
    sessionId: id, bin: PI_BIN, cwd: meta.workspaceRoot,
    args: ["--mode", "rpc", "--no-approve", "--no-context-files", "--tools", "+codemode", "--session-dir", sessionDir, "--session-id", id,
      ...(vm ? [...vmPiArgs(vm.agentDir, { companion: true }), "--model", meta.modelId] : []), "-e", COMPANION_EXTENSION],
    ...(vm && { authorizeModel: (model) => authorizeVmModel(vm.agentDir, model) }),
    env: piEnv({ CODE_SPACE_COMPANION_MCP_URL: "http://127.0.0.1:" + PORT + "/mcp/" + token }),
    onWire: wire, publish: (event) => {
      if (event.type === "turn_completed" || event.type === "turn_error") richInputs.finish(id, event.turnId);
      if (!shuttingDown) broadcast(id, event);
    },
    saveOutput: (refId, output, kind) => saveOutput(id, refId, output, kind),
    onModel: (modelId) => {
      if (!modelId || meta.modelId === modelId) return;
      meta.modelId = modelId;
      saveRegistry();
      broadcast(id, { type: "session_started", meta });
    },
    onExit: (error) => {
      mcpTokens.delete(token);
      if (sessions.get(id)?.session === session) {
        sessions.delete(id);
        if (!shuttingDown) log("Pi companion exited:", id, error.message);
      }
    },
  });
  const entry = { session, meta, logId: id, token, ready: false };
  sessions.set(id, entry); // Pi may discover MCP tools during startup
  mcpTokens.set(token, id);
  if (!eventLog.has(id)) eventLog.set(id, loadEventLog(id));
  try {
    const state = await session.rpc.command("get_state");
    const current = piModelId(state?.model);
    session.modelId = current;
    const selected = meta.modelId && meta.modelId !== current ? await session.setModel(meta.modelId) : state?.model;
    if (vm && meta.modelId === current) await authorizeVmModel(vm.agentDir, selected);
    meta.modelId ||= current;
    if (!meta.modelId) throw new Error("No model is configured. Configure a model provider first.");
    if (meta.name && state.sessionName !== meta.name) await session.rpc.command("set_session_name", { name: meta.name });
    entry.ready = true;
    saveRegistry();
    return entry;
  } catch (error) {
    sessions.delete(id);
    mcpTokens.delete(token);
    await session.rpc.close();
    throw error;
  }
}

async function recoverSession(id, meta) {
  if (!validSessionId(id) || !meta?.workspaceRoot) return false;
  if (recovering.has(id)) return recovering.get(id);
  if (sessions.get(id)?.ready) return true;
  const promise = (async () => {
    try { await openSession(id, meta); unrecovered.delete(id); return true; }
    catch (error) {
      unrecovered.add(id);
      log("could not reopen Pi session", id, String(error.message).slice(0, 200));
      return false;
    }
  })();
  recovering.set(id, promise);
  try { return await promise; } finally { recovering.delete(id); }
}

async function getEntry(id) {
  if (recovering.has(id)) await recovering.get(id);
  const entry = resolveEntry(id);
  if (entry?.ready) return entry;
  const registry = loadRegistry();
  if (!Object.hasOwn(registry, id) || !(await recoverSession(id, registry[id]))) return undefined;
  return resolveEntry(id);
}

async function renameBackendSession(id, name) {
  try { await resolveEntry(id).session.rpc.command("set_session_name", { name }); return name; }
  catch { return null; }
}

// GitHub broker liveness (loopback TLS with the install-generated cert;
// verification is skipped for this local health probe only — no credential
// ever travels over it, mirroring the relay's local-liveness check).
const BROKER_PORT = Number(process.env.MUSE_CODE_SPACE_GITHUB_BROKER_PORT ?? 443);
let brokerUpSyncCache = null;
async function brokerUp() {
  return new Promise((resolve) => {
    const req = httpsGet({ host: "127.0.0.1", port: BROKER_PORT, path: "/__code_space/health",
                      rejectUnauthorized: false, timeout: 2000 }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        try { resolve(res.statusCode === 200 && JSON.parse(body).ok === true); }
        catch { resolve(false); }
      });
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
  });
}
const brokerProber = setInterval(async () => {
  try { brokerUpSyncCache = await brokerUp(); } catch { brokerUpSyncCache = false; }
}, 15000);
if (typeof brokerProber.unref === "function") brokerProber.unref();

// Session GitHub tools (githubTools.mjs) and repo picker (repoSetup.mjs)
// run through the loopback broker on the VM (`github-broker.json` present).
// For local development (`MUSE_CODE_SPACE_GITHUB_BROKER_URL=none`, or when
// `MUSE_CODE_SPACE_RELAY_URL=none` and no broker config exists), the pilot
// falls back to local `gh` and `git` commands unless explicitly disabled
// with `MUSE_CODE_SPACE_GITHUB_BROKER_URL=disconnected`.
const GITHUB_BROKER_CONFIG = process.env.MUSE_CODE_SPACE_GITHUB_BROKER_CONFIG ?? `${HOME}/.config/muse-code-space-pilot/github-broker.json`;
// Spotify companion music (spotify.mjs): host-local config holding only the
// client id + refresh token; install never creates or overwrites it.
const SPOTIFY_CONFIG = process.env.MUSE_CODE_SPACE_SPOTIFY_CONFIG ?? `${HOME}/.config/muse-code-space-pilot/spotify.json`;
const spotify = createSpotifyClient({ configFile: SPOTIFY_CONFIG, brokerCaFile: join(dirname(STATE_BASE), "github-broker-ca.pem") });
const GOOGLE_CONFIG = process.env.MUSE_CODE_SPACE_GOOGLE_CONFIG ?? `${HOME}/.config/muse-code-space-pilot/google.json`;
const google = createGoogleClient({ configFile: GOOGLE_CONFIG, brokerCaFile: join(dirname(STATE_BASE), "github-broker-ca.pem") });
const GITHUB_BROKER_MODE = (process.env.MUSE_CODE_SPACE_GITHUB_BROKER_URL ?? "").trim().toLowerCase();
const GITHUB_DISCONNECTED = ["0", "false", "off", "disconnected", "disabled"].includes(GITHUB_BROKER_MODE);
const GITHUB_SENTINEL = "broker-provided-sentinel";

let ghCliReadyCache = null;
let ghCliCheckedAt = 0;
function checkGhCliReady() {
  return new Promise((resolve) => {
    execFile("gh", ["auth", "status"], { timeout: 5000 }, (error) => {
      ghCliReadyCache = !error;
      ghCliCheckedAt = Date.now();
      resolve(ghCliReadyCache);
    });
  });
}
if (!GITHUB_DISCONNECTED && useDirectGhCli()) {
  void checkGhCliReady();
}

function useDirectGhCli() {
  if (GITHUB_DISCONNECTED) return false;
  if (GITHUB_BROKER_MODE === "none" || GITHUB_BROKER_MODE === "gh") return true;
  return !existsSync(GITHUB_BROKER_CONFIG);
}

function isGitHubEnabled() {
  if (GITHUB_DISCONNECTED) return false;
  if (!useDirectGhCli() && existsSync(GITHUB_BROKER_CONFIG)) return true;
  if (useDirectGhCli()) {
    if (Date.now() - ghCliCheckedAt > 30_000) void checkGhCliReady();
    return ghCliReadyCache !== false;
  }
  return false;
}

function ghCliRequest(method, path, body) {
  return new Promise((resolve, reject) => {
    const args = ["api", "--include", "--method", method, "-H", "Accept: application/vnd.github+json", path];
    if (body !== undefined) args.push("--input", "-");
    const child = execFile("gh", args, { timeout: 15_000, maxBuffer: 2_000_000 }, (_error, stdout, stderr) => {
      const output = String(stdout ?? "");
      const splitMatch = output.match(/\r?\n\r?\n/);
      if (!splitMatch || splitMatch.index === undefined) {
        if (_error) {
          ghCliReadyCache = false;
          reject(new Error(String(stderr || _error.message || "gh api failed").trim().slice(0, 240)));
          return;
        }
        resolve({ status: 0, json: null });
        return;
      }
      ghCliReadyCache = true;
      ghCliCheckedAt = Date.now();
      const head = output.slice(0, splitMatch.index);
      const rawBody = output.slice(splitMatch.index + splitMatch[0].length);
      const statusMatch = head.match(/^HTTP\/[^\s]+\s+(\d{3})/m);
      const status = statusMatch ? Number(statusMatch[1]) : (_error ? 500 : 200);
      let json = null;
      try { json = JSON.parse(rawBody); } catch { /* non-JSON stays null */ }
      resolve({ status, json });
    });
    if (body !== undefined && child.stdin) {
      child.stdin.end(JSON.stringify(body));
    }
  });
}

function githubBrokerRequestOnce(method, path, body) {
  return new Promise((resolve, reject) => {
    const certPath = join(dirname(STATE_BASE), "github-broker-cert.pem");
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = httpsRequest({
      host: "127.0.0.1", port: BROKER_PORT, path, method, timeout: 15000,
      ...(existsSync(certPath) ? { ca: readFileSync(certPath) } : { rejectUnauthorized: false }),
      headers: {
        authorization: `Bearer ${GITHUB_SENTINEL}`,
        accept: "application/vnd.github+json",
        "user-agent": "code-space-pilot",
        ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
      },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => { size += chunk.length; if (size <= 1_000_000) chunks.push(chunk); });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* non-JSON stays null */ }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on("timeout", () => req.destroy(new Error("broker request timed out")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function githubBrokerRequest(method, path, body) {
  if (useDirectGhCli()) {
    return ghCliRequest(method, path, body);
  }
  // The broker occasionally returns a transient 502 on connect; one retry
  // for idempotent reads absorbs it (writes are never replayed).
  const attempts = method === "GET" ? 2 : 1;
  let result;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 300));
    result = await githubBrokerRequestOnce(method, path, body);
    if (result.status !== 502) break;
  }
  return result;
}

function appendMuseInboxRequest(text) {
  readMuseInbox(); // load the seq watermark before appending
  const record = {
    seq: ++museInboxSeq,
    messageId: uuidv7(),
    at: new Date().toISOString(),
    from: { kind: "code-space-ui", name: "Code Space" },
    text,
  };
  appendFileSync(MUSE_INBOX_PATH, `${JSON.stringify(record)}\n`);
  return record;
}

// The dialog's GitHub App step validates + writes credentials in-process
// (see githubAppSetup.mjs for why the old subprocess hand-off hung); the
// broker is not restarted here — activation stays Muse's step below.

// After App credentials are written, the step is only truly done once the
// restarted broker can use them. Probe through the broker at most every
// 10s while activation is pending; a 200 clears the pending flag.
async function probeAppActivation() {
  if (!appActivationPending) return true;
  const now = Date.now();
  if (now - appActivationProbe.at < 10_000) return appActivationProbe.ok;
  appActivationProbe = { at: now, ok: false };
  try {
    const result = await githubBrokerRequestOnce("GET", "/installation/repositories?per_page=1");
    appActivationProbe.ok = result.status === 200;
  } catch { appActivationProbe.ok = false; }
  if (appActivationProbe.ok) { appActivationPending = false; appActivationRequested = false; }
  return appActivationProbe.ok;
}

function gitRead(workspaceRoot, args) {
  return new Promise((resolve) => {
    execFile("git", ["-C", workspaceRoot, ...args], { timeout: 5000, maxBuffer: 2_000_000 }, (error, stdout) => {
      resolve(error ? null : stdout.trim() || null);
    });
  });
}

// Set repo-local git config (per-checkout author override). Resolves
// true only when the values were actually written.
function gitConfigLocal(workspaceRoot, identity) {
  return new Promise((resolve) => {
    execFile("git", ["-C", workspaceRoot, "config", "user.name", identity.name], { timeout: 5000 }, (nameError) => {
      if (nameError) return resolve(false);
      execFile("git", ["-C", workspaceRoot, "config", "user.email", identity.email], { timeout: 5000 }, (emailError) => resolve(!emailError));
    });
  });
}

function gitConfigUnsetLocal(workspaceRoot) {
  return new Promise((resolve) => {
    execFile("git", ["-C", workspaceRoot, "config", "--unset", "user.name"], { timeout: 5000 }, () => {
      execFile("git", ["-C", workspaceRoot, "config", "--unset", "user.email"], { timeout: 5000 }, () => resolve(true));
    });
  });
}

function gitReadRaw(workspaceRoot, args) {
  return new Promise((resolve) => {
    execFile("git", ["-C", workspaceRoot, ...args], { timeout: 5000, maxBuffer: 2_000_000 }, (error, stdout) => {
      resolve(error ? null : String(stdout ?? ""));
    });
  });
}

// Active repository clones keyed by workspaceName (appSessionId), exposed via
// GET /repos/clone-progress so the UI can show a live progress bar during
// large clones. `inFlightSessionStarts` deduplicates concurrent POST /sessions
// calls for the same workspaceName while a clone is still running.
const activeClones = new Map();
const inFlightSessionStarts = new Map();

// Clone a picked repo into a new companion's workspace. Through the
// broker gitconfig when GitHub is provisioned (private repos work and no
// real credential reaches this process); plain https otherwise, which
// covers public repos. Failures are truncated: git stderr can be verbose.
function gitCloneRepo(cloneUrl, dir, onProgress) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      ...(!useDirectGhCli() && existsSync(GITHUB_BROKER_CONFIG) ? githubSessionEnv() : {}),
      GIT_TERMINAL_PROMPT: "0",
    };
    const child = spawn("git", ["clone", "--progress", "--", cloneUrl, dir], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderrTail = "";
    let progressState = { phase: "Cloning", percent: null, transferred: null };
    // No fixed short cap: a large clone that keeps producing progress runs
    // until it finishes. It is killed only after CLONE_STALL_TIMEOUT_MS
    // without any output, or at the CLONE_MAX_DURATION_MS ceiling.
    const startedAt = Date.now();
    let lastProgressAt = startedAt;
    const watchdog = setInterval(() => {
      const reason = cloneTimeoutReason({ startedAt, lastProgressAt, now: Date.now() });
      if (!reason) return;
      clearInterval(watchdog);
      child.kill("SIGTERM");
      reject(new Error(reason === "stalled"
        ? `git clone stalled: no progress for ${Math.round(CLONE_STALL_TIMEOUT_MS / 60_000)} minutes`
        : `git clone timed out after ${Math.round(CLONE_MAX_DURATION_MS / 60_000)} minutes`));
    }, 15_000);
    child.stderr.on("data", (chunk) => {
      lastProgressAt = Date.now();
      const text = chunk.toString("utf8");
      stderrTail = (stderrTail + text).slice(-4000);
      progressState = parseGitCloneProgress(text, progressState);
      if (typeof onProgress === "function") onProgress(progressState);
    });
    child.on("error", (error) => {
      clearInterval(watchdog);
      reject(new Error(String(error?.message ?? error).slice(0, 240)));
    });
    child.on("close", (code) => {
      clearInterval(watchdog);
      if (code === 0) {
        resolve();
        return;
      }
      const detail = stderrTail.trim().split(/[\r\n]+/).filter(Boolean).at(-1) ?? `git clone exited with status ${code}`;
      reject(new Error(detail.slice(0, 240)));
    });
  });
}

function workspaceEntries(dir) {
  try { return readdirSync(dir); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function githubGitContext(workspaceRoot) {
  if (!workspaceRoot) return {};
  const [remote, branch] = await Promise.all([
    gitRead(workspaceRoot, ["config", "--get", "remote.origin.url"]),
    gitRead(workspaceRoot, ["branch", "--show-current"]),
  ]);
  return { remote: remote ?? undefined, branch: branch ?? undefined };
}

// Background PR monitors (prMonitor.mjs): persisted in the state dir and
// polled through the broker once a minute. A material change updates the
// session's pr_monitor transcript row and delivers a turn so the agent
// learns about it without polling itself.
async function notifyPrMonitor(monitor, changes) {
  const entry = await getEntry(monitor.logId);
  if (!entry) return;
  const label = `${monitor.owner}/${monitor.repo}#${monitor.number}`;
  const text = `[GitHub PR monitor] ${label}: ${changes.join("; ")}.${monitor.snapshot?.url ? ` ${monitor.snapshot.url}` : ""}`;
  try { await entry.session.sendUserTurn({ input: [{ type: "text", text }], ifBusy: "queue" }); }
  catch (error) { log("PR monitor update failed:", String(error.message).slice(0, 200)); }
}

const prMonitors = createPrMonitorRegistry({
  storePath: `${STATE_DIR}/pr-monitors.json`,
  brokerRequest: githubBrokerRequest,
  broadcast,
  notify: notifyPrMonitor,
  sessionExists: (logId) => Boolean(resolveEntry(logId)) || Object.hasOwn(loadRegistry(), logId),
  log,
});

const githubToolset = createGitHubToolset({
  enabled: isGitHubEnabled,
  brokerRequest: githubBrokerRequest,
  gitContext: githubGitContext,
  monitors: prMonitors,
});

function healthPayload() {
  const open = [...sessions.values()].filter((entry) => entry.session.busy).length;
  return { ok: bootReady, booting: !bootReady, harness: "pi", sessions: sessions.size,
    home: HOME, terminals: terminals.size(), relay: "disabled",
    github_broker: brokerUpSyncCache === false ? "down" : brokerUpSyncCache === true ? "up" : "unknown",
    unrecovered: [...unrecovered], turns: { open, stuck: [] } };
}
// UUIDv7 for the SS3.1.1 idempotency handle the answer/cancel verbs require.
function uuidv7() {
  const bytes = randomFillSync(new Uint8Array(16));
  const ms = Date.now();
  bytes[0] = Math.floor(ms / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(ms / 2 ** 32) & 0xff;
  bytes[2] = Math.floor(ms / 2 ** 24) & 0xff;
  bytes[3] = Math.floor(ms / 2 ** 16) & 0xff;
  bytes[4] = Math.floor(ms / 2 ** 8) & 0xff;
  bytes[5] = ms & 0xff;
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function boot() {
  syncGitIdentityToGitconfig();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  try { await catalog(); }
  catch (error) { throw new Error("Could not start Pi (" + PI_BIN + "): " + error.message); }
  // Restore event watermarks now, but only launch a companion on demand.
  for (const id of Object.keys(loadRegistry()).filter(validSessionId)) eventLog.set(id, loadEventLog(id));
  prMonitors.boot();
  bootReady = true;
  log("Pi pilot listening on 127.0.0.1:" + PORT);
}

// ---- agent-to-agent messages ----
// muse serve sessions get no native peer messaging (muse 1.4 registers
// session-message targets for TUI sessions only), so the pilot provides it:
// agents use the required Code Space MCP tools; the user's Muse assistant
// uses the app's sendAgentMessage action. The pilot delivers each
// message to the target agent as a new turn (queued if it's busy) whose
// header says who sent it and how to reply, and records it in both
// transcripts. Replies to Muse land in a Muse inbox the app can read.

const MUSE = "muse"; // the reserved name for the user's Muse assistant
// MCP token (from a session's code-space MCP URL) -> backend session id.
const mcpTokens = new Map();

// The user's Muse assistant as agents see it: its avatar name and theme color.
// Defaults to Jolly (the default Muse avatar) in the default Muse color; on a
// Muse VM the assistant sets its real avatar name/color (app action
// setAssistantIdentity). "muse", "jolly" and the assistant's name are
// reserved: no agent can take them, and messages to them go to the assistant.
const ASSISTANT_PATH = `${STATE_DIR}/assistant.json`;
const DEFAULT_ASSISTANT = {
  name: process.env.MUSE_CODE_SPACE_ASSISTANT_NAME || "Jolly",
  color: process.env.MUSE_CODE_SPACE_ASSISTANT_COLOR || "#d0e4fc", // R .816 G .894 B .988
  avatar_data_url: null,
  // The user's own name, provided by the Muse assistant the same way it
  // provides its own name (setAssistantIdentity). Null until it does.
  user_name: process.env.MUSE_CODE_SPACE_USER_NAME || null,
};
function loadAssistant() {
  try {
    const saved = JSON.parse(readFileSync(ASSISTANT_PATH, "utf8"));
    return {
      name: typeof saved.name === "string" && saved.name.trim() ? saved.name.trim() : DEFAULT_ASSISTANT.name,
      color: typeof saved.color === "string" && /^#[0-9a-f]{6}$/i.test(saved.color) ? saved.color : DEFAULT_ASSISTANT.color,
      avatar_data_url: saved.avatar_data_url != null && !validateAssistantAvatar(saved.avatar_data_url) ? saved.avatar_data_url : null,
      user_name: typeof saved.user_name === "string" && saved.user_name.trim() ? saved.user_name.trim() : DEFAULT_ASSISTANT.user_name,
    };
  } catch {
    return { ...DEFAULT_ASSISTANT };
  }
}
let assistant = loadAssistant();
function reservedNames() {
  return new Set([MUSE, "jolly", assistant.name.toLowerCase()]);
}
function isReservedName(name) {
  return reservedNames().has(String(name ?? "").trim().replace(/^@/, "").toLowerCase());
}
const personNamePattern = /^[\p{L}\p{N}][\p{L}\p{N} _.'-]{0,39}$/u;
function setAssistant({ name, color, avatar_data_url, user_name }) {
  const next = { ...assistant };
  if (user_name !== undefined) {
    if (user_name === null) {
      next.user_name = null;
    } else {
      const clean = String(user_name).trim();
      if (!personNamePattern.test(clean)) return { ok: false, error: "user_name must be 1-40 letters, digits, spaces, - or _" };
      next.user_name = clean;
    }
  }
  if (name !== undefined) {
    const clean = String(name).trim();
    if (!/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,39}$/u.test(clean)) return { ok: false, error: "name must be 1–40 letters, digits, spaces, - or _" };
    if (findAgent(clean)) return { ok: false, error: `an agent is already called "${clean}"` };
    next.name = clean;
  }
  if (color !== undefined) {
    if (!/^#[0-9a-f]{6}$/i.test(String(color))) return { ok: false, error: "color must be #rrggbb" };
    next.color = String(color).toLowerCase();
  }
  if (avatar_data_url !== undefined) {
    if (avatar_data_url !== null) {
      const error = validateAssistantAvatar(avatar_data_url);
      if (error) return { ok: false, error };
    }
    next.avatar_data_url = avatar_data_url;
  }
  writeFileSync(ASSISTANT_PATH, JSON.stringify(next, null, 2));
  assistant = next;
  return { ok: true, assistant };
}
const MUSE_INBOX_PATH = `${STATE_DIR}/muse-inbox.jsonl`;
const MUSE_INBOX_MAX = 500;
let museInboxSeq = 0;
// Outstanding UI request asking Muse to initiate the custom.github-broker
// Secure Vault addition (repo picker GitHub setup, broker step). In-memory:
// a pilot restart simply lets the user ask again.
let brokerSetupRequested = false;
// GitHub App step (dialog): help requested from Muse, and credentials
// written by the pilot but not yet activated (broker restart pending).
let appHelpRequested = false;
let appActivationPending = false;
let appActivationRequested = false;
let appActivationProbe = { at: 0, ok: false };

function agentDirectory() {
  return Object.entries(loadRegistry())
    .filter(([, meta]) => meta?.name)
    .map(([id, meta]) => ({ name: meta.name, sessionId: id, busy: Boolean(resolveEntry(id)?.session.busy), workspaceRoot: meta.workspaceRoot ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** An agent by name (case-insensitive) or app-visible session id. */
function findAgent(ref) {
  if (!ref) return undefined;
  const wanted = String(ref).trim().replace(/^@/, "").toLowerCase();
  const saved = Object.entries(loadRegistry()).find(([id, meta]) => id === ref || meta?.name?.toLowerCase() === wanted);
  return saved ? resolveEntry(saved[0]) ?? { logId: saved[0], meta: saved[1] } : undefined;
}

const MAX_SOUL_LENGTH = 8000;
function cleanSoul(value) {
  if (typeof value !== "string") return null;
  const clean = value.trim().slice(0, MAX_SOUL_LENGTH);
  return clean ? clean : null;
}
function soulBlock(soul) {
  const clean = cleanSoul(soul);
  return clean ? `[SOUL.md]\n${clean}` : null;
}

// Told to every named agent on its first turn (the app shows the user's
// prompt from its own DB, so this doesn't clutter the transcript). The
// companion's SOUL.md rides along here so its personality actually shapes
// the conversation; it sits before the --- separator, so transcript
// restore keeps stripping it along with the rest of the preamble.
function agentPreamble(name, soul, projectBriefing) {
  const userClause = assistant.user_name ? ` The user's name is ${assistant.user_name}.` : "";
  const lines = [
    `[Code Space] You are agent "${name}".${userClause} Other agents and the user's Muse assistant (${assistant.name}) may message you; messages arrive as turns starting with "Message from …".`,
    'To message another agent or the assistant, use mcp__code_space__send_message with a name from mcp__code_space__list_agents (including the assistant’s avatar name).',
    'If the user asks "Send @name a message ...", @name refers to a Code Space agent: call mcp__code_space__send_message with to: "name" (without @) and the requested message as text. A quoted mention like @"My Agent" means the exact multiword name. Never use a shell or code-agents for agent messaging.',
    'When you start or preview a web/dev server on 127.0.0.1:<port>, run it in the background until it is listening, call mcp__code_space__preview_screenshot with port: <port>, and paste the returned [![...](.code-space/preview-<port>.png)](http://127.0.0.1:<port>/) Markdown line verbatim into your reply so the user can click it to open the live Preview tab. You can also embed any workspace image in your reply with ![alt](relative/path.png).',
  ];
  const block = soulBlock(soul);
  if (block) lines.push("", block);
  // The project briefing ([Project: …] description/references/PROJECT.md)
  // rides the same hidden channel as the SOUL.
  const briefing = cleanSoul(projectBriefing);
  if (briefing) lines.push("", briefing);
  return lines.join("\n");
}

// Add a routing hint only to an explicit "Send @agent ..." command. The app
// stores/displays the original prompt; the selected agent (not the browser or
// the user's assistant) still makes the actual MCP call as itself. This also
// helps sessions created before the @mention instruction was in the preamble.
function annotateAgentMention(text, sender) {
  if (typeof text !== "string") return text;
  const match = /^send[ \t]+@(?:"((?:\\.|[^"\\\n])*)"|([\p{L}\p{N}_-]+))(?=[\s,.;:!?]|$)/iu.exec(text.trim());
  if (!match) return text;
  let name = match[2];
  try { if (match[1] !== undefined) name = JSON.parse(`"${match[1]}"`); } catch { return text; }
  const assistantRecipient = isReservedName(name);
  const target = assistantRecipient ? undefined : findAgent(name);
  if (target?.logId === sender.logId) return text;
  if (!target?.meta?.name && !assistantRecipient) return text;
  const to = JSON.stringify(target?.meta?.name ?? assistant.name);
  const recipient = target?.meta?.name ? `agent ${JSON.stringify(target.meta.name)}` : `the user's Muse assistant ${JSON.stringify(assistant.name)}`;
  return `[Code Space routing: this request addresses ${recipient}. Use mcp__code_space__send_message with to: ${to} and the message asked for below. Do not do the recipient's task yourself; never use a shell messenger.]\n\n${text}`;
}

function messageHeader(from) {
  if (from.kind === MUSE) {
    return `Message from ${from.name} — the user's Muse assistant (via Code Space). To reply: use mcp__code_space__send_message with to ${JSON.stringify(from.name)}.`;
  }
  return `Message from agent "${from.name}" (via Code Space). To reply: use mcp__code_space__send_message with to "${from.name}".`;
}

function readMuseInbox(since = 0) {
  const out = [];
  try {
    for (const line of readFileSync(MUSE_INBOX_PATH, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        if (typeof message.seq === "number") museInboxSeq = Math.max(museInboxSeq, message.seq);
        if (message.seq > since) out.push(message);
      } catch { /* skip */ }
    }
  } catch { /* no inbox yet */ }
  return out.slice(-MUSE_INBOX_MAX);
}

/**
 * Deliver one message. `from` is {kind:"agent", entry} or {kind:"muse"};
 * `to` is an agent name/id or "muse". Returns { ok, messageId, to, queued } or { ok:false, error, code }.
 */
async function deliverAgentMessage({ from, to, text }) {
  const body = String(text ?? "").trim();
  if (!body) return { ok: false, code: "bad_request", error: "message text is empty" };
  if (body.length > 20000) return { ok: false, code: "bad_request", error: "message is over 20000 characters" };
  const messageId = uuidv7();
  const museRef = { kind: MUSE, name: assistant.name, color: assistant.color, sessionId: null };
  const fromRef = from.kind === MUSE
    ? museRef
    : { kind: "agent", name: from.entry.meta?.name ?? from.entry.logId, sessionId: from.entry.logId };
  const at = new Date().toISOString();

  if (isReservedName(to)) {
    if (from.kind === MUSE) return { ok: false, code: "bad_request", error: "Muse can't message itself" };
    readMuseInbox(); // load the seq watermark
    const record = { seq: ++museInboxSeq, messageId, at, from: fromRef, text: body };
    appendFileSync(MUSE_INBOX_PATH, `${JSON.stringify(record)}\n`);
    broadcast(from.entry.logId, { type: "agent_message", direction: "out", messageId, from: fromRef, to: museRef, text: body });
    return { ok: true, messageId, to: museRef, queued: false };
  }

  const match = findAgent(to);
  if (!match) return { ok: false, code: "unknown_agent", error: `no agent named "${to}" — use mcp__code_space__list_agents` };
  const target = await getEntry(match.logId);
  if (!target) return { ok: false, code: "delivery_failed", error: "Could not reopen the recipient's session." };
  if (from.kind === "agent" && target.logId === from.entry.logId) return { ok: false, code: "bad_request", error: "an agent can't message itself" };
  const toRef = { kind: "agent", name: target.meta?.name ?? target.logId, sessionId: target.logId };
  const queued = target.session.busy;
  let turnText = `${messageHeader(fromRef)}\n\n${body}`;
  if (pendingSeeds.has(target.logId)) {
    turnText = `${pendingSeeds.get(target.logId)}\n\n---\n\n${turnText}`;
    pendingSeeds.delete(target.logId);
  }
  // Recorded before the turn starts so the receiver's transcript shows the
  // message above whatever the agent does with it.
  broadcast(target.logId, { type: "agent_message", direction: "in", messageId, from: fromRef, to: toRef, text: body, queued });
  if (from.kind === "agent") {
    broadcast(from.entry.logId, { type: "agent_message", direction: "out", messageId, from: fromRef, to: toRef, text: body, queued });
  }
  try {
    await target.session.sendUserTurn({ input: [{ type: "text", text: turnText }], ifBusy: "queue" });
    return { ok: true, messageId, to: toRef, queued };
  } catch (e) {
    const error = `delivery failed: ${String(e?.message ?? e).slice(0, 300)}`;
    broadcast(target.logId, { type: "turn_error", error });
    return { ok: false, code: "delivery_failed", error };
  }
}

// What the MCP tools need (mcp.mjs).
const mcpDeps = {
  agentForToken(token) {
    const backendId = mcpTokens.get(token);
    return backendId ? sessions.get(backendId) : undefined;
  },
  listAgents(self) {
    const others = agentDirectory().filter((a) => a.sessionId !== self.logId);
    const lines = others.map((a) => `- ${a.name}${a.busy ? " (busy)" : ""}`);
    lines.push(`- ${assistant.name} — your Muse assistant`);
    return `You are "${self.meta?.name ?? self.logId}". You can message:\n${lines.join("\n")}`;
  },
  sendMessage(self, to, text) {
    return deliverAgentMessage({ from: { kind: "agent", entry: self }, to, text });
  },
  userName() {
    return assistant.user_name;
  },
  askUserRichForm(self, args) {
    return richInputs.request(self, args);
  },
  github: githubToolset,
  google: createGoogleToolset(google),
};

// Permanently forget a session: registry entry, alias, buffers and the
// transcript file (events-<id>.jsonl). Refuses while a turn is running. The
// MSP has no session-delete verb, so muse serve's own session store is left
// alone; the pilot simply never resumes the session again.
function isOwnedWorkspacePath(wsDir) {
  if (typeof wsDir !== "string" || !wsDir.trim()) return false;
  const root = resolve(WORKSPACES);
  const target = resolve(wsDir);
  const rel = relative(root, target);
  return Boolean(rel) && !rel.startsWith("..") && !rel.includes("/") && !rel.includes("\\");
}

function deleteSession(id, requestedWorkspaceRoot = null) {
  richInputs.finish(id);
  const entry = resolveEntry(id);
  const logId = entry?.logId ?? id;
  if (!validSessionId(logId)) return { ok: false, code: "invalid_session", error: "invalid session ID" };
  if (recovering.has(logId) || (entry && (!entry.ready || entry.session.busy))) return { ok: false, code: "turn_running", error: "a turn is running or the session is opening" };
  let existed = false;
  let metaWorkspaceRoot = entry?.meta?.workspaceRoot ?? null;
  for (const [backendId, candidate] of sessions) {
    if (candidate.logId === logId) {
      if (!metaWorkspaceRoot && candidate.meta?.workspaceRoot) metaWorkspaceRoot = candidate.meta.workspaceRoot;
      sessions.delete(backendId);
      mcpTokens.delete(candidate.token);
      void candidate.session.rpc.close().then(() => rmSync(piSessionDir(logId), { recursive: true, force: true }));
      existed = true;
    }
  }
  // Drop only this entry: the file can hold sessions that aren't loaded
  // (e.g. unrecovered), which saveRegistry() would otherwise lose.
  const registry = loadRegistry();
  if (registry[logId]) {
    if (!metaWorkspaceRoot && registry[logId]?.workspaceRoot) metaWorkspaceRoot = registry[logId].workspaceRoot;
    existed = true;
  }
  if (existed) {
    delete registry[logId];
    writeRegistry(registry);
    if (!entry) rmSync(piSessionDir(logId), { recursive: true, force: true });
  }
  prMonitors.forgetSession(logId); // its transcript row is gone; stop watching
  previewWs.closeAllForSession(logId);
  for (const sub of subscribers.get(logId) ?? []) {
    try { sub.end(); } catch { /* already closed */ }
  }
  subscribers.delete(logId);
  eventLog.delete(logId);
  appendCounts.delete(logId);
  pendingSeeds.delete(logId);
  unrecovered.delete(logId);
  if (existsSync(eventPath(logId))) {
    unlinkSync(eventPath(logId));
    existed = true;
  }
  const wsDir = metaWorkspaceRoot ?? (typeof requestedWorkspaceRoot === "string" && requestedWorkspaceRoot.trim() ? requestedWorkspaceRoot.trim() : null);
  if (wsDir && isOwnedWorkspacePath(wsDir) && existsSync(wsDir)) {
    try {
      rmSync(wsDir, { recursive: true, force: true });
      existed = true;
    } catch (error) {
      return { ok: false, code: "workspace_delete_failed", error: `could not delete working directory: ${String(error?.message ?? error).slice(0, 200)}` };
    }
  }
  if (existed) log("deleted session", logId);
  return { ok: true, sessionId: logId, existed };
}

// ---- HTTP API ----
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 25e6) req.destroy(); });
    req.on("end", () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

// Terminals for the UI (shells in session workspaces on this host).
const terminals = createTerminalManager({ log, envExtras: () => githubSessionEnv() });
const previewWs = createPreviewWsManager();

const json = (res, code, obj) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(safeJson(obj));
};

function defaultWorkspacePath(workspaceName) {
  const token = workspaceName
    ? createHash("sha256").update(workspaceName).digest("hex").slice(0, 12)
    : uuidv7().slice(-12);
  return `${WORKSPACES}/${token}`;
}

// Auto-generated names must not attach a new agent to an unrelated directory.
// Explicit user-selected paths intentionally support existing workspaces.
function createWorkspacePath(path, generated) {
  if (!generated) { mkdirSync(path, { recursive: true }); return true; }
  try { mkdirSync(path); return true; }
  catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  }
}

async function createPilotSession(body) {
  const appSessionId = typeof body.workspaceName === "string" && body.workspaceName.trim() ? body.workspaceName.trim() : null;
  if (appSessionId && inFlightSessionStarts.has(appSessionId)) {
    return inFlightSessionStarts.get(appSessionId);
  }
  const promise = createPilotSessionInner(body, appSessionId);
  if (appSessionId) {
    inFlightSessionStarts.set(appSessionId, promise);
    promise.finally(() => {
      if (inFlightSessionStarts.get(appSessionId) === promise) {
        inFlightSessionStarts.delete(appSessionId);
      }
    });
  }
  return promise;
}

async function createPilotSessionInner(body, appSessionId) {
  let attachments;
  try { attachments = validatePromptAttachments(body.attachments); }
  catch (error) { return { code: 400, body: { error: error.message, code: "invalid_attachments" } }; }
  let entry = appSessionId
    ? [...sessions.values()].find((candidate) => candidate.meta?.appSessionId === appSessionId)
    : undefined;
  if (!entry && appSessionId) {
    // A registered session may not be live after a backend restart. Recover
    // it under its original pilot id instead of creating a duplicate.
    const saved = Object.entries(loadRegistry()).find(([, meta]) => meta?.appSessionId === appSessionId);
    if (saved) {
      const [id, meta] = saved;
      if (!(await recoverSession(id, meta))) {
        return { code: 503, body: { error: "existing session could not be recovered", code: "recovery_failed" } };
      }
      entry = resolveEntry(id);
    }
  }
  if (!entry) {
    // Reject before creating a workspace, cloning anything, or launching Pi.
    const managedModel = VM_MODE ? await chooseVmModel(body.modelId) : null;
    if (VM_MODE && !managedModel) return { code: 422, body: { error: VM_MODEL_ERROR, code: "model_unavailable" } };
    const repoPick = body.repo === undefined || body.repo === null ? null : parseRepoInput(body.repo);
    if (body.repo !== undefined && body.repo !== null && !repoPick) {
      return { code: 400, body: { error: "Pick a repository as owner/repo or a github.com URL.", code: "invalid_repo" } };
    }
    // Per-checkout commit author override: only meaningful with a repo, and
    // validated here exactly as at the app layer (fail before any clone).
    const gitAuthor = body.gitAuthor === undefined || body.gitAuthor === null ? null : parseGitIdentity(body.gitAuthor);
    if (body.gitAuthor !== undefined && body.gitAuthor !== null && !gitAuthor) {
      return { code: 400, body: { error: "Provide a valid author name and email for this checkout.", code: "invalid_git_identity" } };
    }
    if (gitAuthor && !repoPick) {
      return { code: 400, body: { error: "A commit author override needs a picked repository.", code: "invalid_git_identity" } };
    }
    // Direct pilot callers also get a short, stable directory without
    // leaking their mutable title or the full workspaceName into the path.
    const wsDir = body.workspaceRoot ?? defaultWorkspacePath(appSessionId);
    if (repoPick) {
      // Clone before the session starts so the agent opens in the repo,
      // not an empty folder it must clone into by hand. A retry that finds
      // the same repo already cloned reuses it.
      const cloneKey = appSessionId || wsDir;
      activeClones.set(cloneKey, {
        repo: repoPick.slug,
        phase: "Connecting to GitHub",
        percent: null,
        transferred: null,
        startedAt: Date.now(),
      });
      try {
        await ensureRepoCloned({
          dir: wsDir,
          repo: repoPick,
          gitClone: gitCloneRepo,
          gitOrigin: (dir) => gitRead(dir, ["config", "--get", "remote.origin.url"]),
          gitHead: (dir) => gitRead(dir, ["rev-parse", "--verify", "HEAD"]),
          removeDir: (dir) => { rmSync(dir, { recursive: true, force: true }); },
          listDir: workspaceEntries,
          onProgress: (progress) => {
            activeClones.set(cloneKey, {
              repo: repoPick.slug,
              phase: progress.phase,
              percent: progress.percent,
              transferred: progress.transferred,
              startedAt: Date.now(),
            });
          },
        });
      } catch (error) {
        return { code: 422, body: { error: `Could not clone ${repoPick.slug}: ${String(error?.message ?? error).slice(0, 300)}`, code: "repo_clone_failed" } };
      } finally {
        activeClones.delete(cloneKey);
      }
    } else if (!createWorkspacePath(wsDir, !body.workspaceRoot || body.generatedWorkspace === true)) {
      return { code: 409, body: { error: "generated working directory already exists; start a new companion", code: "workspace_conflict" } };
    }
    // Apply the per-checkout author as repo-local config (beats the global
    // identity in the session gitconfig). Failure must not lose the session.
    let appliedGitAuthor = null;
    if (gitAuthor && existsSync(join(wsDir, ".git"))) {
      appliedGitAuthor = (await gitConfigLocal(wsDir, gitAuthor)) ? gitAuthor : null;
    }
    const meta = {
      title: body.title ?? null,
      name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : null,
      modelId: managedModel || body.modelId || null,
      createdAt: new Date().toISOString(),
      workspaceRoot: wsDir,
      repo: repoPick?.slug ?? null,
      gitAuthor: appliedGitAuthor ?? effectiveGitIdentity(),
      appSessionId,
      initialTurnId: null,
      soul: cleanSoul(body.soul),
      projectBriefing: cleanSoul(body.project_briefing),
    };
    const id = randomUUID();
    try { entry = await openSession(id, meta); }
    catch (error) {
      if (!repoPick && (!body.workspaceRoot || body.generatedWorkspace === true)) {
        try { rmdirSync(wsDir); } catch { /* preserve any files */ }
      }
      return { code: 422, body: { error: String(error.message).slice(0, 500), code: "pi_start_failed" } };
    }
    broadcast(id, { type: "session_started", meta });
  }
  if (body.prompt && !entry.meta.initialTurnId) {
    let prepared;
    try {
      const firstText = entry.meta.name ? `${agentPreamble(entry.meta.name, entry.meta.soul, entry.meta.projectBriefing)}\n\n---\n\n${body.prompt}` : body.prompt;
      prepared = buildPromptInput(firstText, attachments, entry.meta.workspaceRoot);
      await entry.session.sendUserTurn({
        input: prepared.input,
        reasoningEffort: body.reasoningEffort,
        // Save the idempotency key before sending work across the process
        // boundary. A lost response must not repeat the first prompt.
        beforePrompt(turnId) {
          entry.meta.initialTurnId = turnId;
          saveRegistry();
        },
      });
    } catch (e) {
      if (!e.admissionUnknown) {
        prepared?.discard();
        entry.meta.initialTurnId = null;
        saveRegistry();
        const error = String(e?.message ?? e).slice(0, 500);
        return { code: 422, body: { error, code: "turn_rejected", sessionId: entry.logId } };
      }
    }
  }
  return {
    code: 200,
    body: { sessionId: entry.logId, turnId: entry.meta.initialTurnId ?? null, modelId: entry.meta.modelId, name: entry.meta.name },
  };
}

async function createPilotSessionOnce(body) {
  const key = typeof body.workspaceName === "string" && body.workspaceName.trim() ? body.workspaceName.trim() : null;
  if (!key) return createPilotSession(body);
  const pending = sessionCreates.get(key);
  if (pending) return pending;
  const attempt = createPilotSession(body);
  sessionCreates.set(key, attempt);
  try {
    return await attempt;
  } finally {
    sessionCreates.delete(key);
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;

    if (req.method === "GET" && path === "/health") {
      return json(res, 200, healthPayload());
    }
    // MCP handshakes must work while sessions are resuming; other routes
    // must wait until the registry is reconciled.
    if (!bootReady && !path.startsWith("/mcp/")) {
      return json(res, 503, { error: "pilot is resuming sessions", code: "pilot_starting" });
    }

    // POST /terminals {key, cwd, cols, rows, terminalId?} -> {terminalId, reattached, cwd, number, exited}
    //   (new shell unless terminalId names one of this key's shells to reattach to)
    // GET /terminals?key=K -> {terminals: [{terminalId, number, exited, exitCode, cwd}]}
    // POST /terminals/:id/input {data} · POST /terminals/:id/resize {cols, rows}
    // GET /terminals/:id/output?since=N&waitMs=M -> {data(base64), next, exited, exitCode, truncated}
    // DELETE /terminals/:id
    if (path === "/terminals" || path.startsWith("/terminals/")) {
      const body = req.method === "POST" ? await readBody(req).catch(() => ({})) : {};
      try {
        if (await handleTerminalRoute(terminals, req.method, path, url, body, (code, obj) => json(res, code, obj))) return;
      } catch (e) {
        return json(res, terminalErrorStatus(e), { error: String(e?.message ?? e).slice(0, 300), code: e?.code ?? "terminal_error" });
      }
    }

    // Wire debug log: pilot<->backend JSON-RPC traffic. Capture is always on;
    // POST /debug/wire {clear:true} empties the buffer. GET returns the
    // ring buffer. The UI toggle only shows/hides the panel.
    if (req.method === "GET" && path === "/debug/relay") {
      return json(res, 200, { enabled: false, status: "disabled", entries: [], startedAt: null, lastSuccessAt: null, lastFailureAt: null, error: null });
    }
    if (path === "/debug/wire") {
      if (req.method === "POST") {
        const body = await readBody(req).catch(() => ({}));
        if (body.clear) wireLog.length = 0;
        return json(res, 200, { enabled: true, entries: wireLog.length });
      }
      if (req.method === "GET") {
        return json(res, 200, { enabled: true, entries: wireLog });
      }
    }

    if (req.method === "GET" && path === "/models") return json(res, 200, await catalog());

    // Repos the repo picker offers: what the GitHub broker credential can
    // see. GitHub is optional, so "not set up" is a 200 with enabled:false.
    if (req.method === "GET" && path === "/repos/clone-progress") {
      const workspaceName = url.searchParams.get("workspaceName") ?? "";
      const progress = activeClones.get(workspaceName) ?? null;
      return json(res, 200, progress
        ? {
            active: true,
            repo: progress.repo,
            phase: progress.phase,
            percent: progress.percent,
            transferred: progress.transferred,
          }
        : { active: false, repo: null, phase: null, percent: null, transferred: null });
    }

    if (req.method === "GET" && path === "/repos/search") {
      try {
        if (useDirectGhCli() && ghCliReadyCache === null) {
          await checkGhCliReady();
        }
        return json(res, 200, await searchGitHubRepos({
          enabled: isGitHubEnabled,
          brokerRequest: githubBrokerRequest,
          query: url.searchParams.get("q") ?? "",
        }));
      } catch (error) {
        return json(res, 502, { error: String(error?.message ?? error).slice(0, 300), code: "repo_search_failed" });
      }
    }

    if (req.method === "GET" && path === "/repos") {
      try {
        if (useDirectGhCli() && ghCliReadyCache === null) {
          await checkGhCliReady();
        }
        return json(res, 200, await listGitHubRepos({
          enabled: isGitHubEnabled,
          brokerRequest: githubBrokerRequest,
        }));
      } catch (error) {
        return json(res, 502, { error: String(error?.message ?? error).slice(0, 300), code: "repo_list_failed" });
      }
    }

    if (req.method === "GET" && path === "/sessions") {
      // Stable app-visible ids; the live backend id rides along so the app
      // can follow backend restarts instead of polling a dead watermark.
      return json(res, 200, Object.entries(loadRegistry()).map(([logId, meta]) => ({
        sessionId: logId, backendSessionId: logId,
        title: meta.title ?? null, name: meta.name ?? null, modelId: meta.modelId ?? null,
      })));
    }

    // Manual recovery handle for a registry id the backend doesn't know
    // (e.g. a turn submitted mid-restart): recreate + reseed without
    // changing the app-visible id. Boot-time resumeAll already does this
    // automatically; this covers the gap between restarts.
    // Agent-to-agent messages (see deliverAgentMessage):
    // GET  /agents -> {agents: [{name, sessionId, busy, workspaceRoot}]}
    // POST /messages {from:"muse", to, text} -> {ok, messageId, to, queued}
    //      only the user's Muse assistant uses this route; agents send via
    //      their session-scoped MCP tool, so they cannot spoof a sender.
    // GET  /messages/muse?since=N -> {messages: [...], latest}: replies to Muse
    if (req.method === "GET" && path === "/agents") {
      return json(res, 200, { agents: agentDirectory(), assistant: { name: assistant.name, color: assistant.color } });
    }
    // Global git commit identity: GET -> {identity} (identity file, else a
    // [user] section set by hand in the generated gitconfig, else null).
    // POST {name,email} sets it; POST {identity:null} clears it. Changes are
    // merged into the generated gitconfig immediately.
    if (path === "/git-identity") {
      if (req.method === "GET") return json(res, 200, { identity: effectiveGitIdentity() });
      if (req.method === "POST") {
        const body = await readBody(req).catch(() => ({}));
        if (body.identity === null || (body.name === null && body.email === null)) {
          writeGitIdentityFile(GIT_IDENTITY_PATH, null);
          const gitconfig = join(dirname(STATE_BASE), "gitconfig");
          if (existsSync(gitconfig)) {
            const current = readFileSync(gitconfig, "utf8");
            const cleared = mergeGitIdentityIntoGitconfig(current, null, { clear: true });
            if (cleared !== current) writeFileSync(gitconfig, cleared);
          }
          return json(res, 200, { identity: null });
        }
        const identity = parseGitIdentity({ name: body.name ?? body.identity?.name, email: body.email ?? body.identity?.email });
        if (!identity) return json(res, 400, { error: "Provide a valid author name and email.", code: "invalid_git_identity" });
        writeGitIdentityFile(GIT_IDENTITY_PATH, identity);
        syncGitIdentityToGitconfig();
        return json(res, 200, { identity });
      }
    }
    // GitHub setup progress for the repo picker's setup dialog. Status is
    // derived from the broker config on disk: any config means the broker
    // is provisioned (gh + repo listing), an "app"-mode config additionally
    // means GitHub App authentication (git clone/push) — except while an
    // App credential written by this pilot still awaits broker activation,
    // when the broker probe decides.
    if (path === "/github-setup") {
      if (req.method === "GET") {
        if (useDirectGhCli()) {
          if (ghCliReadyCache === null) await checkGhCliReady();
          if (ghCliReadyCache === true) {
            return json(res, 200, {
              brokerDone: true,
              appDone: true,
              brokerRequested: false,
              appRequested: false,
              appHelpRequested: false,
            });
          }
        }
        let mode = null;
        try {
          if (existsSync(GITHUB_BROKER_CONFIG)) mode = JSON.parse(readFileSync(GITHUB_BROKER_CONFIG, "utf8"))?.mode ?? null;
        } catch { mode = null; }
        const appDone = mode === "app" && (appActivationPending ? await probeAppActivation() : true);
        return json(res, 200, {
          brokerDone: mode !== null, appDone, brokerRequested: brokerSetupRequested && mode === null,
          appRequested: appActivationPending, appHelpRequested,
        });
      }
      if (req.method === "POST") {
        const body = await readBody(req).catch(() => ({}));
        if (body.step === "broker") {
          // Ask the user's Muse assistant to initiate the Secure Vault
          // addition of custom.github-broker: the request lands in the Muse
          // inbox (readMuseMessages), the assistant starts the vault flow
          // with the user in its own surface, and this dialog polls status
          // until the broker credential actually works. Repeated clicks
          // while a request is outstanding do not queue duplicates.
          if (!brokerSetupRequested) {
            brokerSetupRequested = true;
            appendMuseInboxRequest("Please set up the Code Space GitHub broker (gh command support): initiate the Secure Vault addition of a custom API credential named custom.github-broker, then write the surrogate broker config and restart the broker as described in hooks/code-space-assistant-job.md, and let the user know here when the broker is working.");
          }
          return json(res, 200, { brokerDone: false, appDone: false, brokerRequested: true });
        }
        if (body.step === "app-help") {
          // Guidance only: Muse walks the user through creating the App
          // and finding the IDs/key; the key itself is entered in the
          // dialog, never in the assistant conversation.
          if (!appHelpRequested) {
            appHelpRequested = true;
            appendMuseInboxRequest("Please guide me through creating the GitHub App for Code Space (GitHub App step in the repo picker): the App settings, Contents + Pull requests permissions, generating the private key, installing it on selected repositories, and where to find the App ID and installation ID. Remind me not to paste the private key into this conversation — I will enter it in the Code Space dialog.");
          }
          return json(res, 200, { brokerDone: false, appDone: false, appHelpRequested: true });
        }
        if (body.step === "app") {
          const appId = typeof body.appId === "string" ? body.appId.trim() : "";
          const installationId = typeof body.installationId === "string" ? body.installationId.trim() : "";
          const privateKey = typeof body.privateKey === "string" ? body.privateKey : "";
          if (!/^\d+$/.test(appId) || !/^\d+$/.test(installationId)) {
            return json(res, 400, { error: "App ID and installation ID must be numeric.", code: "invalid_github_app" });
          }
          if (!privateKey.includes("-----BEGIN") || !privateKey.includes("PRIVATE KEY-----") || !privateKey.includes("-----END")) {
            return json(res, 400, { error: "That did not look like a PEM private key.", code: "invalid_github_app" });
          }
          const setup = await runGithubAppSetup(appId, installationId, privateKey, {
            configFile: GITHUB_BROKER_CONFIG,
            profileFile: join(HOME, ".profile"),
            brokerCaFile: join(dirname(STATE_BASE), "github-broker-ca.pem"),
          });
          if (!setup.ok) return json(res, 422, { error: setup.error ?? "GitHub App validation failed — nothing written.", code: "github_app_validation_failed" });
          // Credentials are written and validated; the broker still has to
          // be restarted to load them. Ask Muse to activate + verify, and
          // let the status probe confirm before the step shows done.
          appActivationPending = true;
          appActivationProbe = { at: 0, ok: false };
          if (!appActivationRequested) {
            appActivationRequested = true;
            appendMuseInboxRequest("Please activate the Code Space GitHub App broker credential I just entered in the repo picker: restart muse-code-space-github-broker.service (sudo if needed), verify https://127.0.0.1:443/__code_space/health answers ok, and let me know here when git access is working. If the restart or health check fails, tell me the exact failing step.");
          }
          return json(res, 200, { brokerDone: true, appDone: false, appRequested: true });
        }
        return json(res, 400, { error: "Unknown setup step.", code: "invalid_github_setup_step" });
      }
    }
    // Google OAuth is pilot-only. Status and setup responses never include tokens or the client secret.
    if (path === "/google/status" && req.method === "GET") return json(res, 200, await google.status());
    if (path === "/google/setup/start" || path === "/google/setup/complete" || path === "/google/disconnect") {
      if (req.method !== "POST") return json(res, 405, { error: "Expected POST." });
      if (path === "/google/disconnect") {
        try { return json(res, 200, google.disconnect()); }
        catch { return json(res, 500, { error: "Could not remove the Google connection." }); }
      }
      const body = await readBody(req).catch(() => null);
      const fields = path === "/google/setup/start" ? ["client_id", "client_secret"] : ["code", "state"];
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !fields.includes(key))) {
        return json(res, 400, { error: `Expected a Google setup object with ${fields.join(" and ")}.` });
      }
      try {
        const result = path === "/google/setup/start"
          ? await google.startSetup({ clientId: body.client_id, clientSecret: body.client_secret })
          : await google.completeSetup({ code: body.code, state: body.state });
        return json(res, 200, result);
      } catch (error) {
        return json(res, 400, { error: error.message, code: "google_setup_invalid" });
      }
    }
    // Spotify companion music (spotify.mjs). Loopback only, like every
    // pilot route. Responses never contain tokens: status reports only
    // whether a config exists (plus the account display name).
    if (path === "/spotify/status" && req.method === "GET") {
      return json(res, 200, await spotify.status());
    }
    if (path.startsWith("/spotify/")) {
      const body = req.method === "POST" ? await readBody(req).catch(() => ({})) : {};
      try {
        if (path === "/spotify/setup/start" && req.method === "POST") {
          const started = await spotify.startSetup({ clientId: body.client_id, redirectUri: body.redirect_uri });
          return json(res, 200, started);
        }
        if (path === "/spotify/setup/complete" && req.method === "POST") {
          const completed = await spotify.completeSetup({
            code: body.code,
            state: body.state,
            accessToken: body.access_token,
            refreshToken: body.refresh_token,
            expiresIn: body.expires_in,
          });
          return json(res, 200, completed);
        }
        if (path === "/spotify/token-refresh-params" && req.method === "GET") {
          return json(res, 200, spotify.tokenRefreshParams());
        }
        if (path === "/spotify/setup-params" && req.method === "GET") {
          return json(res, 200, spotify.setupParams({ state: url.searchParams.get("state") }));
        }
        if (path === "/spotify/token" && req.method === "POST") {
          return json(res, 200, await spotify.updateTokens({
            accessToken: body.access_token,
            refreshToken: body.refresh_token,
            expiresIn: body.expires_in,
          }));
        }
        if (path === "/spotify/disconnect" && req.method === "POST") {
          return json(res, 200, await spotify.disconnect());
        }
        if (!spotify.isConnected()) {
          return json(res, 409, { error: "Spotify is not connected", code: "spotify_not_connected" });
        }
        if (path === "/spotify/devices" && req.method === "GET") {
          return json(res, 200, { devices: await spotify.devices() });
        }
        if (path === "/spotify/playback" && req.method === "GET") {
          return json(res, 200, { playback: await spotify.playback() });
        }
        if (path === "/spotify/play" && req.method === "POST") {
          return json(res, 200, await spotify.play({ contextUri: body.context_uri, deviceId: body.device_id }));
        }
        if (path === "/spotify/pause" && req.method === "POST") return json(res, 200, await spotify.pause());
        if (path === "/spotify/resume" && req.method === "POST") return json(res, 200, await spotify.resume({ deviceId: body.device_id }));
        if (path === "/spotify/next" && req.method === "POST") return json(res, 200, await spotify.next());
        if (path === "/spotify/previous" && req.method === "POST") return json(res, 200, await spotify.previous());
        if (path === "/spotify/volume" && req.method === "POST") {
          return json(res, 200, await spotify.setVolume(body.volume_percent));
        }
        return json(res, 404, { error: "Unknown Spotify route", code: "spotify_unknown_route" });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === "Spotify is not connected") {
          return json(res, 409, { error: message, code: "spotify_not_connected" });
        }
        // Setup validation fails fast with a precise client error; playback
        // and token failures are upstream (Spotify) errors.
        const isSetup = path.startsWith("/spotify/setup/");
        return json(res, isSetup ? 400 : 502, { error: message.slice(0, 300), code: isSetup ? "spotify_setup_invalid" : "spotify_error" });
      }
    }
    // Full assistant identity is fetched separately; avatars never enter message events.
    if (path === "/assistant") {
      if (req.method === "GET") return json(res, 200, assistant);
      if (req.method === "POST") {
        const body = await readBody(req).catch(() => ({}));
        const result = setAssistant({ name: body.name, color: body.color, avatar_data_url: body.avatar_data_url, user_name: body.user_name });
        return json(res, result.ok ? 200 : 400, result.ok ? result.assistant : result);
      }
    }
    // Code Space MCP server for one agent (see mcp.mjs): POST JSON-RPC.
    const mMcp = path.match(/^\/mcp\/([^/]+)$/);
    if (mMcp) {
      if (req.method !== "POST") {
        res.writeHead(req.method === "DELETE" ? 200 : 405, { allow: "POST" });
        return res.end();
      }
      const body = await readBody(req).catch(() => null);
      const response = await handleMcpRequest(decodeURIComponent(mMcp[1]), body, mcpDeps);
      if (response === null) {
        res.writeHead(202);
        return res.end();
      }
      return json(res, 200, response);
    }
    if (req.method === "POST" && path === "/messages") {
      const body = await readBody(req).catch(() => ({}));
      if (String(body.from ?? "").toLowerCase() !== MUSE) {
        return json(res, 403, { ok: false, code: "mcp_required", error: "agents must use the Code Space send_message MCP tool" });
      }
      const result = await deliverAgentMessage({ from: { kind: MUSE }, to: body.to, text: body.text });
      return json(res, result.ok ? 200 : result.code === "unknown_agent" ? 404 : 400, result);
    }
    if (req.method === "GET" && path === "/messages/muse") {
      const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
      const messages = readMuseInbox(since);
      return json(res, 200, { messages, latest: museInboxSeq });
    }

    // POST /sessions/:id/git-author {name,email} | {identity:null}: set or
    // clear the per-checkout commit author as repo-local git config in the
    // session workspace. Clearing unsets it, so the global identity in the
    // session gitconfig applies again.
    const mGitAuthor = path.match(/^\/sessions\/([^/]+)\/git-author$/);
    if (req.method === "POST" && mGitAuthor) {
      const entry = await getEntry(decodeURIComponent(mGitAuthor[1]));
      if (!entry) return json(res, 404, { error: "unknown session", code: "unknown_session" });
      const body = await readBody(req).catch(() => ({}));
      const wsDir = entry.meta?.workspaceRoot ?? null;
      if (!wsDir || !existsSync(join(wsDir, ".git"))) {
        return json(res, 409, { error: "session workspace is not a git checkout", code: "not_a_checkout" });
      }
      if (body.identity === null || (body.name === null && body.email === null)) {
        await gitConfigUnsetLocal(wsDir);
        entry.meta.gitAuthor = effectiveGitIdentity();
        saveRegistry();
        return json(res, 200, { ok: true, identity: entry.meta.gitAuthor });
      }
      const identity = parseGitIdentity(body);
      if (!identity) return json(res, 400, { error: "Provide a valid author name and email.", code: "invalid_git_identity" });
      if (!(await gitConfigLocal(wsDir, identity))) {
        return json(res, 500, { error: "could not write git config in the session workspace", code: "git_config_failed" });
      }
      entry.meta.gitAuthor = identity;
      saveRegistry();
      return json(res, 200, { ok: true, identity });
    }

    // POST /sessions/:id/rename {name} -> {name}: rename the agent in Muse
    // (session/rename); returns the canonical name Muse settled.
    const mRename = path.match(/^\/sessions\/([^/]+)\/rename$/);
    if (req.method === "POST" && mRename) {
      const entry = await getEntry(decodeURIComponent(mRename[1]));
      if (!entry) return json(res, 404, { error: "unknown session", code: "unknown_session" });
      const body = await readBody(req).catch(() => ({}));
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name) return json(res, 400, { error: "name required", code: "bad_request" });
      if (isReservedName(name)) return json(res, 409, { error: `"${name}" is reserved for the user's Muse assistant`, code: "reserved_name" });
      const canonical = await renameBackendSession(entry.session.sessionId, name);
      if (!canonical) return json(res, 409, { error: "Rename rejected", code: "rename_rejected" });
      entry.meta.name = canonical;
      if (body.soul !== undefined) {
        entry.meta.soul = cleanSoul(body.soul);
        // The next user turn carries the new companion's personality ahead
        // of it (via the pending-seed slot), so a handoff changes how the
        // agent works from its very next reply.
        const block = soulBlock(entry.meta.soul);
        if (block) {
          const existing = pendingSeeds.get(entry.logId);
          pendingSeeds.set(entry.logId, existing ? `${block}\n\n${existing}` : block);
        }
      }
      saveRegistry();
      return json(res, 200, { name: canonical });
    }

    if (req.method === "POST" && /^\/sessions\/[^/]+\/workflows\/[^/]+\/cancel$/.test(path)) {
      return json(res, 501, { error: "Workflows are not supported.", code: "unsupported" });
    }

    // DELETE /sessions/:id -> { ok, sessionId, existed } (idempotent) | 409 turn_running
    const mDelete = path.match(/^\/sessions\/([^/]+)$/);
    if (req.method === "DELETE" && mDelete) {
      const result = deleteSession(decodeURIComponent(mDelete[1]), url.searchParams.get("workspaceRoot"));
      return json(res, result.ok ? 200 : 409, result);
    }

    // GET /sessions/:id/preview/ports?port=<optionalPort>
    const mPreviewPorts = path.match(/^\/sessions\/([^/]+)\/preview\/ports$/);
    if (req.method === "GET" && mPreviewPorts) {
      const id = decodeURIComponent(mPreviewPorts[1]);
      const entry = resolveEntry(id);
      const registry = entry ? null : loadRegistry();
      const meta = entry?.meta ?? registry?.[id] ?? null;
      const wsDir = meta?.workspaceRoot ?? null;
      const checkPort = Number(url.searchParams.get("port") ?? 0);
      const [ports, activeReachable] = await Promise.all([
        wsDir && existsSync(wsDir)
          ? discoverWorkspaceListeningPorts({ workspaceRoot: wsDir })
          : Promise.resolve([]),
        checkPort > 0 && isAllowedPreviewPort(checkPort)
          ? probeLocalPort(checkPort)
          : Promise.resolve(null),
      ]);
      return json(res, 200, { ports, activeReachable });
    }

    // POST /sessions/:id/preview/request
    const mPreviewReq = path.match(/^\/sessions\/([^/]+)\/preview\/request$/);
    if (req.method === "POST" && mPreviewReq) {
      const id = decodeURIComponent(mPreviewReq[1]);
      const entry = resolveEntry(id);
      const registry = entry ? null : loadRegistry();
      const meta = entry?.meta ?? registry?.[id] ?? null;
      if (!meta) return json(res, 404, { error: "unknown session", code: "unknown_session" });
      const body = await readBody(req);
      const result = await proxyPreviewHttpRequest({
        port: Number(body.port),
        method: body.method,
        path: body.path,
        headers: body.headers,
        bodyBase64: body.bodyBase64,
        previewBasePath: body.previewBasePath,
        sessionId: id,
      });
      return json(res, 200, result);
    }

    // POST /sessions/:id/preview/ws
    const mPreviewWs = path.match(/^\/sessions\/([^/]+)\/preview\/ws$/);
    if (req.method === "POST" && mPreviewWs) {
      const id = decodeURIComponent(mPreviewWs[1]);
      const entry = resolveEntry(id);
      const registry = entry ? null : loadRegistry();
      const meta = entry?.meta ?? registry?.[id] ?? null;
      if (!meta) return json(res, 404, { error: "unknown session", code: "unknown_session" });
      const body = await readBody(req);
      const cmd = body.cmd;
      if (cmd === "open") {
        return json(res, 200, previewWs.open({
          sessionId: id,
          clientId: String(body.clientId ?? ""),
          port: Number(body.port),
          path: String(body.path ?? "/"),
          protocols: Array.isArray(body.protocols) ? body.protocols : [],
        }));
      }
      if (cmd === "send") {
        return json(res, 200, previewWs.send({
          sessionId: id,
          clientId: String(body.clientId ?? ""),
          data: String(body.data ?? ""),
        }));
      }
      if (cmd === "poll") {
        return json(res, 200, await previewWs.pollAsync({
          sessionId: id,
          since: body.since && typeof body.since === "object" ? body.since : {},
          waitMs: Number(body.waitMs ?? 0),
        }));
      }
      if (cmd === "close") {
        return json(res, 200, previewWs.close({
          sessionId: id,
          clientId: String(body.clientId ?? ""),
        }));
      }
      return json(res, 400, { error: "invalid preview ws command" });
    }

    // GET /sessions/:id/vcs-status -> { isGitCheckout, branch, headSha, uncommittedFileCount, totalAdditions, totalDeletions, files, smartlogCommits }
    const mVcsStatus = path.match(/^\/sessions\/([^/]+)\/vcs-status$/);
    if (req.method === "GET" && mVcsStatus) {
      const id = decodeURIComponent(mVcsStatus[1]);
      const entry = resolveEntry(id);
      const registry = entry ? null : loadRegistry();
      const meta = entry?.meta ?? registry?.[id] ?? null;
      const wsDir = meta?.workspaceRoot ?? null;
      if (!wsDir || !existsSync(wsDir)) {
        return json(res, 200, {
          isGitCheckout: false,
          branch: null,
          headSha: null,
          uncommittedFileCount: 0,
          totalAdditions: 0,
          totalDeletions: 0,
          files: [],
          smartlogCommits: [],
        });
      }
      const status = await readGitVcsStatus({
        dir: wsDir,
        gitExec: (args) => gitReadRaw(wsDir, args),
      });
      return json(res, 200, status);
    }

    const mRecover = path.match(/^\/sessions\/([^/]+)\/recover$/);
    if (req.method === "POST" && mRecover) {
      const id = mRecover[1];
      if (resolveEntry(id)) return json(res, 200, { sessionId: id, recovered: false });
      const registry = loadRegistry();
      const meta = registry[id];
      if (!meta) return json(res, 404, { error: "unknown session", code: "unknown_session" });
      const ok = await recoverSession(id, meta);
      if (!ok) return json(res, 500, { error: "recovery failed; see the session transcript for details", code: "recovery_failed" });
      unrecovered.delete(id);
      return json(res, 200, { sessionId: id, recovered: true });
    }

    const mInputs = path.match(/^\/sessions\/([^/]+)\/user-inputs(?:\/(answer|cancel))?$/);
    if (mInputs) {
      const id = decodeURIComponent(mInputs[1]);
      const entry = resolveEntry(id);
      if (!entry && !Object.hasOwn(loadRegistry(), id)) return json(res, 404, { error: "unknown session", code: "unknown_session" });
      if (req.method === "GET" && !mInputs[2]) {
        const inputs = [...(entry?.session.inputs.values() ?? [])].map(({ userInputId, turnId, autoResolutionMs, questions }) => ({ userInputId, turnId, autoResolutionMs, questions }));
        inputs.push(...richInputs.list(id));
        return json(res, 200, { inputs });
      }
      if (req.method === "POST" && mInputs[2]) {
        const body = await readBody(req);
        const cancel = mInputs[2] === "cancel";
        const answers = cancel ? null : body.answers;
        if (!cancel && (!Array.isArray(answers) || answers.length < 1 || answers.length > 10)) {
          return json(res, 400, { error: "Provide one to ten answers", code: "bad_request" });
        }
        try {
          if (!richInputs.respond(entry, body.userInputId, answers) && !entry?.session.answerInput(body.userInputId, answers)) {
            return json(res, 404, { error: "No pending question", code: "input_not_pending" });
          }
          return json(res, 200, { ok: true, userInputId: body.userInputId });
        } catch (error) { return json(res, 400, { error: error.message, code: "answer_rejected" }); }
      }
    }

    const mInterrupt = path.match(/^\/sessions\/([^/]+)\/turns\/interrupt$/);
    if (req.method === "POST" && mInterrupt) {
      const entry = resolveEntry(decodeURIComponent(mInterrupt[1]));
      if (entry?.session.turn) richInputs.finish(entry.logId, entry.session.turn.turnId);
      const turnId = await entry?.session.interrupt();
      if (!turnId) return json(res, 409, { error: "No active turn", code: "interrupt_not_admitted" });
      return json(res, 200, { ok: true, turnId });
    }

    const mCompact = path.match(/^\/sessions\/([^/]+)\/compact$/);
    if (req.method === "POST" && mCompact) {
      const entry = await getEntry(decodeURIComponent(mCompact[1]));
      if (!entry) return json(res, 404, { error: "unknown session", code: "unknown_session" });
      try {
        await entry.session.compact();
        return json(res, 200, { ok: true, status: "accepted" });
      } catch (error) { return json(res, 400, { error: error.message, code: "compact_rejected" }); }
    }

    if (req.method === "POST" && path === "/sessions") {
      const body = await readBody(req);
      const result = await createPilotSessionOnce(body);
      return json(res, result.code, result.body);
    }

    // A live, read-only file tab. Session ownership and its workspace root
    // come from the saved pilot entry; the client may supply only a path.
    const mFileRead = path.match(/^\/sessions\/([^/]+)\/files\/read$/);
    if (req.method === "POST" && mFileRead) {
      const id = decodeURIComponent(mFileRead[1]);
      const meta = validSessionId(id) ? resolveEntry(id)?.meta ?? loadRegistry()[id] : null;
      if (!meta?.workspaceRoot) return json(res, 404, { error: "unknown session", code: "unknown_session" });
      const body = await readBody(req).catch(() => ({}));
      const result = readWorkspaceFile(meta.workspaceRoot, body.path);
      return json(res, result.ok ? 200 : result.code, result);
    }

    const mImageRead = path.match(/^\/sessions\/([^/]+)\/files\/read-image$/);
    if (req.method === "POST" && mImageRead) {
      const id = decodeURIComponent(mImageRead[1]);
      const meta = validSessionId(id) ? resolveEntry(id)?.meta ?? loadRegistry()[id] : null;
      if (!meta?.workspaceRoot) return json(res, 404, { error: "unknown session", code: "unknown_session" });
      const body = await readBody(req).catch(() => ({}));
      const result = readWorkspaceImage(meta.workspaceRoot, body.path);
      return json(res, result.ok ? 200 : result.code, result);
    }

    const mFilesList = path.match(/^\/sessions\/([^/]+)\/files\/list$/);
    if (req.method === "POST" && mFilesList) {
      const id = decodeURIComponent(mFilesList[1]);
      const meta = validSessionId(id) ? resolveEntry(id)?.meta ?? loadRegistry()[id] : null;
      if (!meta?.workspaceRoot) return json(res, 404, { error: "unknown session", code: "unknown_session" });
      const body = await readBody(req).catch(() => ({}));
      const result = listWorkspaceDirectory(meta.workspaceRoot, typeof body.path === "string" ? body.path : "");
      return json(res, result.ok ? 200 : result.code, result);
    }

    // Read a stored tool's full output on demand. The worker supplies an
    // item/ref pair from its own DB, never from a browser-provided ref.
    const mToolOutput = path.match(/^\/sessions\/([^/]+)\/tools\/output$/);
    if (req.method === "POST" && mToolOutput) {
      const id = decodeURIComponent(mToolOutput[1]);
      const body = await readBody(req);
      const isPatch = body.outputRef === `${body.itemId}-patch`;
      if (!validSessionId(id) || typeof body.itemId !== "string" || !validSessionId(body.itemId) ||
          !validSessionId(body.outputRef ?? "") || (!isPatch && body.outputRef !== body.itemId) ||
          !Number.isSafeInteger(body.offsetBytes) || body.offsetBytes < 0) return json(res, 400, { error: "invalid tool output request" });
      try {
        const data = readFileSync(toolOutputPath(id, body.outputRef));
        let end = Math.min(data.length, body.offsetBytes + 256 * 1024);
        while (end < data.length && (data[end] & 0xc0) === 0x80) end--;
        return json(res, 200, { content: data.subarray(body.offsetBytes, end).toString("utf8"), encoding: "utf8", mediaType: isPatch ? "application/json" : "text/plain",
          byteLen: data.length, offsetBytes: body.offsetBytes, eof: end >= data.length });
      } catch { return json(res, 404, { error: "Tool output not found" }); }
    }

    const mTurn = path.match(/^\/sessions\/([^/]+)\/turns$/);
    if (req.method === "POST" && mTurn) {
      const body = await readBody(req);
      if (typeof body.text !== "string" || !body.text.trim()) return json(res, 400, { error: "text required", code: "bad_request" });
      let attachments;
      try { attachments = validatePromptAttachments(body.attachments); }
      catch (error) { return json(res, 400, { error: error.message, code: "invalid_attachments" }); }
      const entry = await getEntry(decodeURIComponent(mTurn[1]));
      if (!entry) return json(res, 404, { error: "unknown or unavailable session", code: "unknown_session" });
      const seed = pendingSeeds.get(entry.logId);
      const text = (seed ? seed + "\n\n---\n\n" : "") + annotateAgentMention(body.text, entry);
      const t0 = Date.now();
      const previousModelId = entry.meta.modelId;
      let prepared;
      try {
        let modelId = body.modelId || undefined;
        if (modelId === "pi-default") {
          const { models } = await catalog();
          modelId = models.find((m) => m.isDefault)?.modelId;
          if (!modelId) throw new Error("No default model is configured.");
        }
        prepared = buildPromptInput(text, attachments, entry.meta.workspaceRoot);
        const turn = await entry.session.sendUserTurn({ input: prepared.input,
          ifBusy: body.ifBusy ?? "queue", modelId, reasoningEffort: body.reasoningEffort });
        if (seed && pendingSeeds.get(entry.logId) === seed) pendingSeeds.delete(entry.logId);
        return json(res, 200, { turnId: turn.turnId, admitMs: Date.now() - t0,
          modelSwitched: previousModelId !== entry.meta.modelId, modelId: entry.meta.modelId });
      } catch (error) {
        if (!error.admissionUnknown) prepared?.discard();
        return json(res, 400, { error: String(error.message).slice(0, 500), code: "turn_rejected" });
      }
    }

    // JSON poll endpoint for the worker (request/response actions can't hold SSE).
    // GET /sessions/:id/poll?since=N -> { events: [...], latestSeq }
    const mPoll = path.match(/^\/sessions\/([^/]+)\/poll$/);
    if (req.method === "GET" && mPoll) {
      const since = Number(url.searchParams.get("since") ?? 0);
      const entry = resolveEntry(mPoll[1]);
      if (entry) {
        const events = (eventLog.get(entry.logId) ?? []).filter((e) => e.seq > since);
        const hasOpenTurn = entry.session.busy;
        return json(res, 200, {
          events, latestSeq: eventSeq,
          sessionId: entry.logId, backendSessionId: entry.session.sessionId,
          hasOpenTurn,
        });
      }
      // No live backend session (failed recovery, mid-restart): still serve
      // the persisted transcript — including recovery_failed — so the app
      // can surface it instead of spinning on a dead watermark.
      if (validSessionId(mPoll[1]) && (eventLog.has(mPoll[1]) || existsSync(eventPath(mPoll[1])))) {
        const fileEvents = loadEventLog(mPoll[1]).filter((e) => e.seq > since);
        const latest = fileEvents.length
          ? fileEvents[fileEvents.length - 1].seq
          : since;
        return json(res, 200, {
          events: fileEvents, latestSeq: latest,
          sessionId: mPoll[1], backendSessionId: null,
          hasOpenTurn: false,
        });
      }
      return json(res, 404, { error: "unknown session", code: "unknown_session" });
    }

    const mEvents = path.match(/^\/sessions\/([^/]+)\/events$/);
    if (req.method === "GET" && mEvents) {
      const sessionId = decodeURIComponent(mEvents[1]);
      if (!validSessionId(sessionId) || !Object.hasOwn(loadRegistry(), sessionId)) {
        return json(res, 404, { error: "unknown session" });
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");
      for (const ev of eventLog.get(sessionId) ?? []) {
        res.write(`data: ${safeJson(ev)}\n\n`);
      }
      let set = subscribers.get(sessionId);
      if (!set) { set = new Set(); subscribers.set(sessionId, set); }
      set.add(res);
      const hb = setInterval(() => { try { res.write(": hb\n\n"); } catch {} }, 25000);
      req.on("close", () => { clearInterval(hb); set.delete(res); });
      return;
    }

    return json(res, 404, { error: "not found" });
  } catch (e) {
    log("http error:", String(e).slice(0, 200));
    return json(res, 500, { error: String(e).slice(0, 300) });
  }
});

async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(sig, "received — closing Pi companions");
  terminals.closeAll();
  await Promise.allSettled([...sessions.values()].map(async ({ session }) => {
    // Cancel while the pipe is still writable; EOF alone lets Pi finish
    // pending work, potentially keeping tools alive after a pilot restart.
    if (session.turn?.promptSent) session.rpc.send({ type: "abort" });
    await session.rpc.close();
  }));
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

const isMainModule =
  !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
  boot().catch((e) => { console.error("boot failed:", e); process.exit(1); });
}

export const __test__ = {
  resolveEntry, loadRegistry, createPilotSessionOnce, defaultWorkspacePath, createWorkspacePath,
  healthPayload, agentDirectory, agentPreamble, cleanSoul, soulBlock, annotateAgentMention, mcpDeps,
  isReservedName, setAssistant, loadAssistant, getAssistant: () => assistant, findAgent, deliverAgentMessage,
  readMuseInbox, withProxyFallback, githubSessionEnv, brokerUp, parseProxyAssignments, deleteSession, uuidv7, sessions,
};
