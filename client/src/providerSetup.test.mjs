import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { companionModelAccess } from "../../server/src/companionModels.ts";
import { connectedProvidersFromModels, modelProviders, providerForModel, providerSetupPrompt } from "./providerSetup.ts";
import { autoDismissProvidersCardOnce, isUiItemDismissed, setUiItemDismissed } from "./starterExamples.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("setup catalog covers exactly the documented providers, with fixed HTTPS links", () => {
  const guide = read("../../docs/INSTALL_GUIDE_FOR_MUSE_ASSISTENT.md");
  const documented = [...guide.matchAll(/^\| [^|\n]+ \| `(vm-[a-z]+)` \|/gm)].map((match) => match[1]);
  assert.ok(documented.length > 0);
  const chatIds = modelProviders.filter(({ kind }) => kind !== "decision").map(({ id }) => id);
  assert.deepEqual(chatIds.sort(), documented.sort());
  // Decision-capable entries resolve under Pi built-in provider IDs, which
  // the guide's decision-model table documents in the same order of truth.
  const decisionSection = guide.slice(guide.indexOf("### Optional: decision"), guide.indexOf("## 2."));
  const documentedDecision = [...decisionSection.matchAll(/^\| `([a-z][a-z0-9-]*)`[^|\n]*\|/gm)].map((match) => match[1]);
  assert.ok(documentedDecision.length > 0);
  const decisionIds = modelProviders
    .filter(({ kind }) => kind !== "chat")
    .map(({ id }) => id.replace(/^vm-/, ""));
  assert.deepEqual(decisionIds.sort(), documentedDecision.sort());
  for (const provider of modelProviders) {
    const url = new URL(provider.accountUrl);
    assert.equal(url.protocol, "https:");
    assert.ok(url.hostname && !url.username && !url.password && !url.search && !url.hash);
  }
});

test("provider resolution only recognizes supported qualified model IDs", () => {
  assert.equal(providerForModel("vm-anthropic/claude-sonnet-4-6")?.id, "vm-anthropic");
  assert.equal(providerForModel("vm-openrouter/anthropic/claude-sonnet-4.6")?.id, "vm-openrouter");
  assert.equal(providerForModel("typesafe/jev-latest")?.id, "typesafe");
  for (const id of ["pi-default", "claude-sonnet-4-6", "vm-openai/", "vm-openai/ ", "vm-bedrock/model", "vm-openai-extra/model"]) {
    assert.equal(providerForModel(id), undefined, id);
  }
});

test("decision providers get a codemode setup prompt, not a chat-provider prompt", () => {
  const typesafe = modelProviders.find(({ id }) => id === "typesafe");
  assert.ok(typesafe);
  const prompt = providerSetupPrompt(typesafe);
  assert.match(prompt, /Typesafe \(JEV\) decision and image models for Code Space codemode/);
  assert.match(prompt, /built-in provider "typesafe", credential custom\.typesafe/);
  assert.match(prompt, /typesafe\/jev-latest/);
  assert.doesNotMatch(prompt, /as a model provider/);
  assert.match(prompt, /Secure Vault/);
  assert.match(prompt, /Don’t ask me to paste an API key into chat/);
});

test("dual providers ask for the chat route and the decision block in one prompt", () => {
  const openai = modelProviders.find(({ id }) => id === "vm-openai");
  assert.ok(openai);
  const prompt = providerSetupPrompt(openai);
  assert.match(prompt, /add OpenAI \(vm-openai\) as a model provider for Code Space/);
  assert.match(prompt, /Also enable its decision and image models for Code Space codemode/);
  assert.match(prompt, /built-in provider "openai", same credential/);
  assert.match(prompt, /openai\/gpt-6-luna/);
  const anthropic = modelProviders.find(({ id }) => id === "vm-anthropic");
  assert.ok(anthropic);
  assert.doesNotMatch(providerSetupPrompt(anthropic), /decision/);
});

test("the prompt names the selected provider and only requests a model that belongs to it", () => {
  const id = "vm-anthropic/claude-sonnet-4-6";
  const provider = providerForModel(id);
  assert.ok(provider);
  const prompt = providerSetupPrompt(provider, id);
  assert.match(prompt, /Anthropic \(Claude\) \(vm-anthropic\).*Code Space/);
  assert.ok(prompt.includes(JSON.stringify(id)));
  assert.match(prompt, /Secure Vault/);
  assert.match(prompt, /Don’t ask me to paste an API key into chat/);
  for (const model of [undefined, "pi-default", "unknown/vendor", "vm-openai/gpt-model"]) {
    assert.equal(providerSetupPrompt(provider, model), providerSetupPrompt(provider));
  }
});

test("unknown access during an outage does not trigger setup, but a confirmed empty catalog does", () => {
  for (const preferredId of ["pi-default", "vm-anthropic/claude-sonnet-4-6"]) {
    const companion = { model: { preferredId, ifUnavailable: "unavailable" } };
    assert.equal(companionModelAccess(companion, undefined).status, "ready");
    assert.equal(companionModelAccess(companion, []).status, "unavailable");
  }
});

test("connected providers are derived from live models for both VM and direct prefixes", () => {
  assert.equal(connectedProvidersFromModels(undefined), undefined);
  assert.deepEqual(connectedProvidersFromModels([]), []);
  const providers = connectedProvidersFromModels([
    { id: "vm-openai/gpt-5.4" },
    { id: "vm-openai/gpt-5.4-mini" },
    { id: "anthropic/claude-sonnet-4-6" },
    { id: "custom-local/my-model" },
    { id: "unqualified-model" },
  ]);
  assert.deepEqual(
    providers?.map(({ id, name, modelCount, setupProvider }) => ({
      id,
      name,
      modelCount,
      setupId: setupProvider?.id ?? null,
    })),
    [
      { id: "anthropic", name: "Anthropic (Claude)", modelCount: 1, setupId: "vm-anthropic" },
      { id: "custom-local", name: "custom-local", modelCount: 1, setupId: null },
      { id: "vm-openai", name: "OpenAI", modelCount: 2, setupId: "vm-openai" },
    ],
  );
});

test("welcome provider card auto-dismisses once on first connected provider and stays visible if restored", () => {
  const storage = new Map();
  const prevWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
    },
    dispatchEvent: () => true,
  };
  try {
    assert.equal(isUiItemDismissed("providers"), false);
    assert.equal(autoDismissProvidersCardOnce(), true);
    assert.equal(isUiItemDismissed("providers"), true);
    // Restoring from Dismissed items keeps the card visible and does not re-auto-dismiss.
    setUiItemDismissed("providers", false);
    assert.equal(isUiItemDismissed("providers"), false);
    assert.equal(autoDismissProvidersCardOnce(), false);
    assert.equal(isUiItemDismissed("providers"), false);
  } finally {
    globalThis.window = prevWindow;
  }
});

test("the unavailable notice, expandable menu section, and welcome card use the shared setup dialog", () => {
  const notice = read("./CompanionAccess.tsx");
  const menu = read("./WireDebug.tsx");
  const dialog = read("./ModelProviderSetup.tsx");
  const welcome = read("./HomeWelcomeCard.tsx");
  assert.match(notice, /providerForModel\(modelId\)/);
  assert.match(notice, /<ProviderSetupActions/);
  assert.match(notice, /Choose a provider/);
  assert.match(notice, /<ModelProviderSetupDialog/);
  assert.match(menu, /<details className="session-menu-section" role="group" aria-label="Model providers">/);
  assert.match(menu, /connectedProviders\.map/);
  assert.match(menu, /label: "Connect new provider"/);
  assert.match(menu, /<ModelProviderSetupDialog/);
  assert.match(welcome, /autoDismissProvidersCardOnce/);
  assert.match(welcome, /companionModelAccess\(companion, models\)\.status === "ready"/);
  assert.match(welcome, /resolveStarterExamplesForAvailableCompanions\(\s*readyCompanions/);
  assert.ok(welcome.indexOf('id: "providers"') < welcome.indexOf('id: "starter"'));
  assert.match(welcome, /<WelcomeModelProviderCard/);
  assert.match(dialog, /export function WelcomeModelProviderCard/);
  assert.match(dialog, /Open a provider’s API account page/);
  assert.match(dialog, /FEATURED_PROVIDERS\.map/);
  assert.match(dialog, /MORE_PROVIDERS\.map/);
  assert.match(dialog, /<ExpandButton/);
  assert.match(dialog, /if \(await copyTextToClipboard\(prompt\)\) \{\s*setCopyState\("copied"\)/);
  assert.match(dialog, /Clipboard unavailable\. Copy this prompt manually/);
});
