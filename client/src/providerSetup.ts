// Public setup links for the providers documented in
// docs/INSTALL_GUIDE_FOR_MUSE_ASSISTENT.md. This is not the live access list.
// Chat providers are the VM `vm-*` routes from the guide's provider table.
// Decision providers expose Pi built-in classifier/image models to codemode
// through a built-in provider credential block (the guide's decision-model
// subsection); they add no chat models. A provider can be both: its chat
// route is the `vm-*` entry and the same credential also unlocks its
// built-in decision/image models.
export const modelProviders = [
  { id: "vm-anthropic", name: "Anthropic (Claude)", accountUrl: "https://console.anthropic.com/settings/keys", kind: "chat" },
  { id: "vm-cerebras", name: "Cerebras", accountUrl: "https://cloud.cerebras.ai/", kind: "chat" },
  { id: "vm-deepseek", name: "DeepSeek", accountUrl: "https://platform.deepseek.com/api_keys", kind: "chat" },
  { id: "vm-fireworks", name: "Fireworks", accountUrl: "https://app.fireworks.ai/", kind: "chat" },
  { id: "vm-google", name: "Google (Gemini)", accountUrl: "https://aistudio.google.com/api-keys", kind: "chat" },
  { id: "vm-groq", name: "Groq", accountUrl: "https://console.groq.com/keys", kind: "chat" },
  { id: "vm-huggingface", name: "Hugging Face", accountUrl: "https://huggingface.co/settings/tokens", kind: "chat" },
  { id: "vm-minimax", name: "MiniMax", accountUrl: "https://platform.minimax.io/user-center/basic-information/interface-key", kind: "chat" },
  { id: "vm-mistral", name: "Mistral", accountUrl: "https://console.mistral.ai/api-keys", kind: "chat" },
  { id: "vm-moonshotai", name: "Moonshot (Kimi)", accountUrl: "https://platform.moonshot.ai/console/api-keys", kind: "chat" },
  { id: "vm-nvidia", name: "NVIDIA", accountUrl: "https://build.nvidia.com/", kind: "chat" },
  { id: "vm-openai", name: "OpenAI", accountUrl: "https://platform.openai.com/api-keys", kind: "both", decisionExample: "openai/gpt-6-luna" },
  { id: "vm-openrouter", name: "OpenRouter", accountUrl: "https://openrouter.ai/settings/keys", kind: "both" },
  { id: "vm-together", name: "Together AI", accountUrl: "https://api.together.ai/settings/api-keys", kind: "chat" },
  { id: "vm-xai", name: "xAI (Grok)", accountUrl: "https://console.x.ai/", kind: "chat" },
  { id: "typesafe", name: "Typesafe (JEV)", accountUrl: "https://console.typesafe.ai/keys", kind: "decision", decisionExample: "typesafe/jev-latest" },
] as const;

export type ModelProvider = (typeof modelProviders)[number];

export type ConnectedProvider = {
  id: string;
  name: string;
  modelCount: number;
  setupProvider?: ModelProvider;
};

function findProviderMeta(providerId: string): ModelProvider | undefined {
  return (
    modelProviders.find(({ id }) => id === providerId) ??
    modelProviders.find(({ id }) => id === `vm-${providerId}`)
  );
}

function displayProviderName(providerId: string, setupProvider?: ModelProvider): string {
  if (setupProvider) return setupProvider.name;
  const normalized = providerId.toLowerCase();
  if (normalized === "meta" || normalized === "vm-meta") return "Meta";
  return providerId;
}

export function connectedProvidersFromModels(
  models: readonly { id: string }[] | undefined,
): ConnectedProvider[] | undefined {
  if (models === undefined) return undefined;
  const counts = new Map<string, number>();
  for (const model of models) {
    const slash = model.id.indexOf("/");
    if (slash <= 0 || !model.id.slice(slash + 1).trim()) continue;
    const providerId = model.id.slice(0, slash);
    counts.set(providerId, (counts.get(providerId) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([id, modelCount]) => {
      const setupProvider = findProviderMeta(id);
      return {
        id,
        name: displayProviderName(id, setupProvider),
        modelCount,
        ...(setupProvider ? { setupProvider } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id));
}

export function providerForModel(modelId: string): ModelProvider | undefined {
  // Model IDs are provider/model. Keep everything after the first slash as
  // part of the model name (e.g. OpenRouter's vendor/model IDs).
  const slash = modelId.indexOf("/");
  if (slash <= 0 || !modelId.slice(slash + 1).trim()) return undefined;
  return modelProviders.find(({ id }) => id === modelId.slice(0, slash));
}

// The Pi built-in provider ID a setup entry's decision/image models resolve
// under: the entry's own ID minus any `vm-` chat-route prefix.
export function decisionProviderId(provider: ModelProvider): string {
  return provider.id.replace(/^vm-/, "");
}

export function providerSetupPrompt(provider: ModelProvider, modelId?: string): string {
  const parts: string[] = [];
  if (provider.kind !== "decision") {
    const model = modelId && providerForModel(modelId)?.id === provider.id
      ? ` Please enable the requested model ${JSON.stringify(modelId)} if supported.`
      : "";
    parts.push(`Please add ${provider.name} (${provider.id}) as a model provider for Code Space using the documented Secure Vault setup.${model}`);
  }
  if (provider.kind !== "chat") {
    const builtin = decisionProviderId(provider);
    const example = "decisionExample" in provider && provider.decisionExample
      ? `, for example ${provider.decisionExample}`
      : "";
    parts.push(
      provider.kind === "decision"
        ? `Please enable ${provider.name} decision and image models for Code Space codemode using the documented decision-model setup (built-in provider ${JSON.stringify(builtin)}, credential custom.${builtin})${example}.`
        : `Also enable its decision and image models for Code Space codemode using the documented decision-model setup (built-in provider ${JSON.stringify(builtin)}, same credential)${example}.`,
    );
  }
  parts.push("If I haven’t connected the credential yet, tell me what to connect in Secure Vault. Don’t ask me to paste an API key into chat.");
  return parts.join(" ");
}
