import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseVmModelPolicy, readyVmProviders, vmPiArgs, vmProviderForModel } from "./pi-vm-policy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const route = { id: "vm-approved", api: "openai-responses", baseUrl: "https://approved.invalid/v1", credential: "custom.vm-demo" };
const policy = (agentDir, providers = [route]) => ({ version: 1, agentDir, providers });
const model = { provider: route.id, id: "ready-model", api: route.api, baseUrl: route.baseUrl };

test("VM routes match only custom provider ID, exact base URL, and API; old Muse route is never approved", async () => {
  const config = parseVmModelPolicy(policy("/managed-pi"));
  assert.equal(vmProviderForModel(config, { ...model, baseUrl: route.baseUrl + "/" }).credential, route.credential);
  for (const m of [{ ...model, provider: "openai" }, { ...model, baseUrl: "https://sub.approved.invalid/v1" },
    { ...model, baseUrl: "https://approved.invalid/other" }, { ...model, api: "openai-completions" }]) assert.equal(vmProviderForModel(config, m), null);
  for (const baseUrl of ["https://api.meta.ai/v1", "https://api.meta.ai./v1", "https://other.api.meta.ai/v1",
    "http://public.invalid/v1", "https://user:secret@approved.invalid/v1", "https://approved.invalid/v1?alt=1"]) {
    assert.throws(() => parseVmModelPolicy(policy("/managed-pi", [{ ...route, baseUrl }])), /Invalid VM provider/);
  }
  assert.throws(() => parseVmModelPolicy(policy("/managed-pi", [{ ...route, credential: "custom.meta-model-api" }])), /Invalid VM provider/);
  assert.equal(vmProviderForModel(await readyVmProviders(config, async () => false), model), null);
  assert.equal(vmProviderForModel(await readyVmProviders(config, async () => { throw Error("unavailable"); }), model), null);
  assert.ok(vmProviderForModel(await readyVmProviders(config, async (name) => name === route.credential), model));
  assert.ok(vmPiArgs("/managed-pi", { companion: true }).includes("builtin:codemode"));
  assert.ok(!vmPiArgs("/managed-pi").includes("builtin:codemode"));
});

test("VM pilot is healthy but unavailable before credentials and refuses turns after revocation", { timeout: 30000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "code-space-vm-policy-"));
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  const gate = join(tmp, "mock-vault-ready");
  const marker = join(tmp, "pi-started");
  const file = join(tmp, "pi-model-policy.json");
  const state = join(tmp, "state"), workspaces = join(tmp, "workspaces");
  const pi = join(bin, "pi"), fake = join(here, "fixtures/fake-pi.mjs");
  writeFileSync(pi, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, { mode: 0o700 });
  // Fixture for the platform's exit-status-only Vault check. No secret or
  // actual network route exists in this test.
  writeFileSync(join(bin, "python3"), '#!/bin/sh\ntest "$2" = custom.vm-demo && test -f "$FAKE_VM_CREDENTIAL"\n', { mode: 0o700 });
  const socket = createServer(); socket.listen(0, "127.0.0.1"); await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const env = { ...process.env, HOME: tmp, PATH: `${bin}:${process.env.PATH}`, MUSE_CODE_SPACE_VM_MODE: "0",
    MUSE_CODE_SPACE_PI_BIN: pi, MUSE_CODE_SPACE_PILOT_PORT: String(port), MUSE_CODE_SPACE_PILOT_STATE_DIR: state,
    MUSE_CODE_SPACE_VM_MODEL_POLICY: file, MUSE_CODE_SPACE_WORKSPACES: workspaces, MUSE_CODE_SPACE_GITHUB_BROKER_URL: "disconnected",
    FAKE_PI_VM_MARKER: marker, FAKE_VM_CREDENTIAL: gate };
  const child = spawn(process.execPath, [join(here, "pilot.mjs"), "--vm"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (b) => { log += b; }); child.stderr.on("data", (b) => { log += b; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const closed = once(child, "close"); child.kill("SIGTERM"); await closed; }
    rmSync(tmp, { recursive: true, force: true });
  });
  const api = async (path, body) => {
    const result = await fetch(`http://127.0.0.1:${port}${path}`, { method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    return { status: result.status, body: await result.json() };
  };
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) assert.fail(log);
    try { if ((await api("/health")).body.ok) break; } catch {}
    await delay(40);
  }
  assert.equal((await api("/health")).body.ok, true, log);
  assert.deepEqual((await api("/models")).body.models, []);
  writeFileSync(file, JSON.stringify(policy(join(tmp, "managed"))));
  assert.deepEqual((await api("/models")).body.models, []);
  const blocked = join(workspaces, "blocked");
  assert.equal((await api("/sessions", { workspaceRoot: blocked, prompt: "must not run" })).status, 422);
  assert.equal(existsSync(blocked), false);
  assert.equal(existsSync(marker), false, "Pi is never started before a credential is verified");

  writeFileSync(gate, "ready");
  assert.deepEqual((await api("/models")).body.models.map((m) => [m.modelId, m.isDefault]), [["vm-approved/ready-model", true]]);
  assert.equal((await api("/sessions", { modelId: "vm-approved/wrong-host", workspaceRoot: blocked, prompt: "must not run" })).status, 422);
  const allowed = await api("/sessions", { workspaceName: "allowed", prompt: "first" });
  assert.equal(allowed.status, 200, JSON.stringify(allowed));
  const path = `/sessions/${allowed.body.sessionId}`;
  for (let i = 0; i < 60 && (await api(`${path}/poll`)).body.hasOpenTurn; i++) await delay(40);
  rmSync(gate);
  const rejected = await api(`${path}/turns`, { text: "must not reach Pi" });
  assert.equal(rejected.status, 400, JSON.stringify(rejected));
  assert.match(rejected.body.error, /Secure Vault credential/);
  const events = (await api(`${path}/poll`)).body.events;
  assert.ok(events.some((e) => e.item?.kind === "agentMessage" && e.item.text.includes("first")));
  assert.ok(!events.some((e) => e.item?.kind === "userMessage" && e.item.text.includes("must not reach Pi")));
});
