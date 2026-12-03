// VM-only model selection policy. This is defense in depth, not an egress
// firewall: only the platform can approve a route or inject a credential.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("./check_pi_vm_credential.py", import.meta.url));
const PROVIDER = /^vm-[a-z0-9][a-z0-9-]{0,62}$/;
const CREDENTIAL = /^custom\.[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const API = new Set(["anthropic-messages", "openai-completions", "openai-responses"]);

function endpoint(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\s\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash ||
        // Keep the retired Muse Model API unavailable even if misconfigured.
        /(?:^|\.)api\.meta\.ai\.?$/.test(url.hostname)) return null;
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) return null;
    return url.href.replace(/\/+$/, "");
  } catch { return null; }
}

export function parseVmModelPolicy(raw) {
  if (!raw || raw.version !== 1 || typeof raw.agentDir !== "string" || !isAbsolute(raw.agentDir) ||
      !Array.isArray(raw.providers) || raw.providers.length > 16) throw new Error("Invalid VM model policy");
  const providers = new Map();
  for (const p of raw.providers) {
    const baseUrl = endpoint(p?.baseUrl);
    // A custom VM alias avoids accidentally using a built-in provider's
    // ambient cloud credentials or default host.
    if (!p || typeof p.id !== "string" || !PROVIDER.test(p.id) || providers.has(p.id) ||
        !API.has(p.api) || !baseUrl || typeof p.credential !== "string" || !CREDENTIAL.test(p.credential) ||
        p.credential === "custom.meta-model-api") throw new Error("Invalid VM provider entry");
    providers.set(p.id, { baseUrl, api: p.api, credential: p.credential });
  }
  return { agentDir: raw.agentDir, providers };
}

export function readVmModelPolicy(file, fallbackAgentDir) {
  try { return parseVmModelPolicy(JSON.parse(readFileSync(file, "utf8"))); }
  catch { return { agentDir: fallbackAgentDir, providers: new Map() }; }
}

export function vmProviderForModel(policy, model) {
  const entry = policy.providers.get(model?.provider);
  return entry && entry.api === model?.api && entry.baseUrl === endpoint(model?.baseUrl) ? entry : null;
}

export function vmPiArgs(agentDir, { companion = false } = {}) {
  return ["--agent-dir", agentDir, "--no-extensions", "--no-skills", "--no-prompt-templates",
    ...(companion ? ["-e", "builtin:mcp", "-e", "builtin:codemode"] : [])];
}

export function verifyVmCredential(name) {
  if (!CREDENTIAL.test(name) || name === "custom.meta-model-api") return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile("python3", [helper, name], { timeout: 4000, maxBuffer: 4096 }, (error) => resolve(!error));
  });
}

export async function readyVmProviders(policy, verify = verifyVmCredential) {
  const checks = new Map();
  const rows = await Promise.all([...policy.providers].map(async ([id, entry]) => {
    if (!checks.has(entry.credential)) checks.set(entry.credential, Promise.resolve().then(() => verify(entry.credential)).catch(() => false));
    return [id, (await checks.get(entry.credential)) === true];
  }));
  return { ...policy, providers: new Map(rows.filter(([, ready]) => ready).map(([id]) => [id, policy.providers.get(id)])) };
}
