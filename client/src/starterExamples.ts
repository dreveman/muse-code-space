export type StarterCompanionRef = {
  id: string;
  name: string;
};

export type DismissibleUiItemId =
  | "examples"
  | "companions"
  | "spotify"
  | "tips"
  | "providers"
  | "add-companion";

export type DismissibleUiItemMeta = {
  id: DismissibleUiItemId;
  storageKey: string;
  label: string;
  description: string;
};

export const DISMISSIBLE_UI_ITEMS: readonly DismissibleUiItemMeta[] = [
  {
    id: "examples",
    storageKey: "muse-code-space:welcome-examples-dismissed",
    label: "Starter examples card",
    description: "Show the starter project examples on the welcome card",
  },
  {
    id: "companions",
    storageKey: "muse-code-space:welcome-companions-dismissed",
    label: "Pick a companion card",
    description: "Show the companion picker card on the welcome card",
  },
  {
    id: "spotify",
    storageKey: "muse-code-space:welcome-spotify-dismissed",
    label: "Spotify playlist card",
    description: "Show the companion playlist card on the welcome card",
  },
  {
    id: "tips",
    storageKey: "muse-code-space:welcome-tips-dismissed",
    label: "Feature tips card",
    description: "Show the Code Space tips card on the welcome card",
  },
  {
    id: "providers",
    storageKey: "muse-code-space:welcome-providers-dismissed",
    label: "Model providers card",
    description: "Show the model provider setup card on the welcome card",
  },
  {
    id: "add-companion",
    storageKey: "muse-code-space:hide-add-companion",
    label: "Add companion button",
    description: "Show the Add companion button in the sidebar",
  },
] as const;

export const DISMISSED_ITEMS_EVENT = "muse-code-space:dismissed-items";
export const PROVIDERS_AUTO_DISMISSED_KEY = "muse-code-space:welcome-providers-auto-dismissed";

export function hasAutoDismissedProvidersCard(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(PROVIDERS_AUTO_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function autoDismissProvidersCardOnce(): boolean {
  if (typeof window === "undefined" || hasAutoDismissedProvidersCard()) return false;
  try {
    window.localStorage.setItem(PROVIDERS_AUTO_DISMISSED_KEY, "1");
  } catch { /* ignore */ }
  if (!isUiItemDismissed("providers")) {
    setUiItemDismissed("providers", true);
    return true;
  }
  return false;
}

export function isUiItemDismissed(id: DismissibleUiItemId): boolean {
  const meta = DISMISSIBLE_UI_ITEMS.find((item) => item.id === id);
  if (!meta || typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(meta.storageKey);
    if (raw !== null) return raw === "1" || raw === "true";
    if (id === "add-companion") {
      return window.localStorage.getItem("muse-code-space:show-add-companion") === "false";
    }
    return false;
  } catch {
    return false;
  }
}

export function setUiItemDismissed(id: DismissibleUiItemId, dismissed: boolean): void {
  const meta = DISMISSIBLE_UI_ITEMS.find((item) => item.id === id);
  if (!meta || typeof window === "undefined") return;
  try {
    if (id === "add-companion") {
      window.localStorage.setItem(meta.storageKey, String(dismissed));
    } else {
      window.localStorage.setItem(meta.storageKey, dismissed ? "1" : "0");
    }
  } catch { /* ignore */ }
  if (typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new Event(DISMISSED_ITEMS_EVENT));
  }
}

export function getDismissedUiItems(): DismissibleUiItemMeta[] {
  return DISMISSIBLE_UI_ITEMS.filter((item) => isUiItemDismissed(item.id));
}

export type StarterExampleId = "game" | "trip-overview" | "shopping-list";

export type StarterExampleDefinition = {
  id: StarterExampleId;
  preferredCompanionId: string;
  cardHeadline: string;
  cardDescription: (assistantName: string) => string;
  actionLabel: (companionName: string) => string;
  subtitle: (assistantName: string) => string;
  shortTitle: string;
  visiblePrompt: string;
  instructions: (assistantName: string) => string;
};

const STARTER_INSTRUCTIONS_OPEN = "<code-space-starter-instructions>";
const STARTER_INSTRUCTIONS_CLOSE = "</code-space-starter-instructions>";

export function stripStarterInstructions(content: string): string {
  const startIdx = content.indexOf(STARTER_INSTRUCTIONS_OPEN);
  if (startIdx === -1) return content;
  const endIdx = content.indexOf(STARTER_INSTRUCTIONS_CLOSE, startIdx);
  if (endIdx === -1) {
    return content.slice(0, startIdx).trimEnd();
  }
  const before = content.slice(0, startIdx).trimEnd();
  const after = content.slice(endIdx + STARTER_INSTRUCTIONS_CLOSE.length).trimStart();
  if (before && after) return `${before}\n\n${after}`;
  return before || after;
}

export function buildStarterPrompt(
  example: StarterExampleDefinition,
  assistantName = "your Muse assistant",
): string {
  const resolvedAssistant = assistantName.trim() || "your Muse assistant";
  return `${example.visiblePrompt}\n\n${STARTER_INSTRUCTIONS_OPEN}\n${example.instructions(resolvedAssistant).trim()}\n${STARTER_INSTRUCTIONS_CLOSE}`;
}

export const STARTER_EXAMPLES: readonly StarterExampleDefinition[] = [
  {
    id: "game",
    preferredCompanionId: "nova",
    cardHeadline: "Create a playable Space game.",
    cardDescription: (assistantName) =>
      `Design a jump runner or custom trivia game with ${assistantName}, play it in live preview, and publish it.`,
    actionLabel: (companionName) => `Build a game with ${companionName}`,
    subtitle: (assistantName) => `Trivia with ${assistantName} or a Muse Jump game`,
    shortTitle: "Build a game",
    visiblePrompt: "Let’s build and deploy a custom game together!",
    instructions: (assistantName) => `
You are guiding a user who may have never written or read code before through creating, previewing, and deploying their own playable web game in Code Space.

CRITICAL COMMUNICATION RULES:
- Never use programming jargon (do not mention TypeScript, React, Drizzle, SQLite, schemas, ports, bash commands, or file paths) in your messages or questions.
- Keep your tone warm, encouraging, and focused on game design, fun, and visuals.

STEP 1 — NOTIFY ${assistantName.toUpperCase()} FIRST (\`mcp__code_space__SendMessageToMuseAssistant\`):
Before starting the interview, immediately call \`mcp__code_space__SendMessageToMuseAssistant\` (\`to: "${assistantName}"\`) to let ${assistantName} know you’ve been asked to build a starter Space game for the user, and ask ${assistantName} to keep an eye on your session and unblock or give you a kick if you get stuck.

STEP 2 — INTERVIEW THE USER (\`mcp__code_space__AskUserRichForm\`):
Right after notifying ${assistantName}, call \`mcp__code_space__AskUserRichForm\` with \`timeout: null\` and these 3 questions:
1. \`kind: "choice"\`, \`header: "Game"\`, \`question: "What kind of game should we build?"\`:
   - \`"Muse Jump"\` — \`"Fast endless runner (like the Chrome Dino game) where you jump and duck past obstacles"\`
   - \`"Muse Trivia Challenge"\` — \`"Interactive trivia game with custom questions powered by ${assistantName}"\`
   - \`"Cosmic Catch"\` — \`"Arcade game where you catch falling stars and power-ups while dodging hazards"\`
2. \`kind: "choice"\`, \`header: "Style"\`, \`question: "What visual vibe should it have?"\`:
   - \`"Retro Arcade"\` — \`"Crisp arcade look with synth sound effects and high-score flair"\`
   - \`"Cozy & Playful"\` — \`"Warm colors, smooth rounded cards, and cheerful animations"\`
   - \`"Neon Space"\` — \`"Dark starfield backdrop with glowing neon accents"\`
3. \`kind: "embed"\`, \`header: "Character"\`, \`question: "Want to sketch your hero character or an obstacle on the Scratchpad? (Optional — skip if you’d like me to design it!)"\`, \`required: false\`, \`embed: { type: "scratchpad" }\`.

STEP 3 — BUILD, OPEN LIVE PREVIEW (\`mcp__code_space__StartPreview\`), AND WAIT FOR USER APPROVAL:
After receiving the user's answers:
- Build a complete, polished, playable web game in your workspace (with touch + keyboard controls, score & high-score tracking, sound effects via Web Audio API, and smooth animations; if the user drew a sketch on the Scratchpad, incorporate their drawing as the hero sprite or emblem).
- Structure it as a Hatch TypeScript Space web app (\`client/\`, \`server/src/schema.ts\`, \`server/src/actions.ts\`, \`drizzle/\`, \`space.json.template\`) when persistence (such as high scores or trivia packs in \`app.db\`) is used, or with a local dev server.
- Start the dev server in the background, verify it responds over HTTP, and call \`mcp__code_space__StartPreview\` so the live **Preview** tab opens automatically for the user to play right inside Code Space.
- **Do NOT message ${assistantName} to publish the game yet.** Invite the user to play it in the **Preview** tab, offer to make any tweaks they want, and tell them to let you know when they’re ready to publish it to their Muse app.

STEP 4 — PUBLISH WHEN THE USER SAYS IT'S READY (\`mcp__code_space__SendMessageToMuseAssistant\`):
Only after the user tells you they are happy with the preview and ready to publish:
1. Call \`mcp__code_space__SendMessageToMuseAssistant\` to ask ${assistantName} to stage and publish the game as a Hatch Space web artifact from your workspace directory (and if the user chose *Muse Trivia Challenge*, ask ${assistantName} to seed personalized trivia questions into the Space via \`artifact.invoke_action\`).
2. Because ${assistantName} checks companion messages periodically in the background, give the user a short message they can send directly to ${assistantName} in the Muse app to install it immediately (replacing \`<YourName>\` with your companion name):
   > \`Check your messages from <YourName> who finished my game that is ready to be published.\`
`,
  },
  {
    id: "trip-overview",
    preferredCompanionId: "poppy",
    cardHeadline: "Keep every trip booking in one view.",
    cardDescription: (assistantName) =>
      `A clean timeline for flights, hotels, and reservations that ${assistantName} populates from your email inbox.`,
    actionLabel: (companionName) => `Build a trip overview page with ${companionName}`,
    subtitle: () => "Timeline of flights, hotels & bookings from your inbox",
    shortTitle: "Build a trip overview page",
    visiblePrompt: "Let’s build a Trip Overview page that stays updated with my travel bookings.",
    instructions: (assistantName) => `
You are guiding a user who may have never written or read code before through creating, previewing, and deploying a personal Trip Overview web app populated by ${assistantName}.

CRITICAL COMMUNICATION RULES:
- Never use programming jargon (do not mention TypeScript, React, Drizzle, SQLite, schemas, ports, bash commands, or file paths) in your messages or questions.
- Keep your tone calm, clear, and focused on helping the user feel confident and organized about their flights, hotels, and bookings.

STEP 1 — NOTIFY ${assistantName.toUpperCase()} FIRST (\`mcp__code_space__SendMessageToMuseAssistant\`):
Before starting the interview, immediately call \`mcp__code_space__SendMessageToMuseAssistant\` (\`to: "${assistantName}"\`) to let ${assistantName} know you’ve been asked to build a starter Trip Overview app for the user, and ask ${assistantName} to keep an eye on your session and unblock or give you a kick if you get stuck.

STEP 2 — INTERVIEW THE USER (\`mcp__code_space__AskUserRichForm\`):
Right after notifying ${assistantName}, call \`mcp__code_space__AskUserRichForm\` with \`timeout: null\` and these 3 questions:
1. \`kind: "choice"\`, \`header: "Trips"\`, \`question: "Which trips should your overview highlight first?"\`:
   - \`"Next upcoming trip"\` — \`"Put my next trip front-and-center with a countdown and full booking timeline"\`
   - \`"All planned trips"\` — \`"Show a trip switcher for all upcoming trips and weekend getaways"\`
   - \`"A trip I'm planning now"\` — \`"Start with a specific destination I’m putting together"\`
2. \`kind: "choice"\`, \`header: "Layout"\`, \`question: "What view gives you the most confidence while traveling?"\`:
   - \`"Day-by-day booking timeline"\` — \`"Chronological timeline of flights, hotel check-ins, transfers, and dining"\`
   - \`"Boarding & check-in cards"\` — \`"At-a-glance cards with confirmation codes, terminals, check-in times, and addresses"\`
   - \`"Timeline + readiness checklist"\` — \`"Full booking timeline paired with a pre-trip checklist and missing-booking alerts"\`
3. \`kind: "text"\`, \`header: "Details"\`, \`question: "Any upcoming destination or preference to start with? (Optional — ${assistantName} will also populate bookings automatically from your email inbox.)"\`, \`required: false\`, \`placeholder: "e.g. Tokyo in May, window seats, or leave blank"\`.

STEP 3 — BUILD, OPEN LIVE PREVIEW (\`mcp__code_space__StartPreview\`), AND WAIT FOR USER APPROVAL:
After receiving the user's answers:
- Build a complete Hatch TypeScript Space web app (\`client/\`, \`server/src/schema.ts\`, \`server/src/actions.ts\`, \`drizzle/\`, \`space.json.template\`) in your workspace.
- Include durable SQLite tables in \`server/src/schema.ts\` for \`trips\` (destination, start/end dates, cover theme, notes) and \`bookings\` (trip_id, category: flight/hotel/car/train/dining/activity, provider, title, confirmation_code, start_time, end_time, location, status: confirmed/check-in_ready/attention, source_email_subject) and expose clean server actions (\`listTrips\`, \`upsertTrip\`, \`upsertBooking\`, \`deleteBooking\`) in \`server/src/actions.ts\`.
- Seed realistic sample bookings (or the destination the user mentioned) so the timeline looks rich immediately, start the local dev server, and call \`mcp__code_space__StartPreview\` so the **Preview** tab opens automatically.
- **Do NOT message ${assistantName} to publish the app yet.** Invite the user to explore the Trip Overview in the **Preview** tab, offer to adjust anything they’d like, and tell them to let you know when it’s ready to publish to their Muse app.

STEP 4 — PUBLISH & SYNC WHEN THE USER SAYS IT'S READY (\`mcp__code_space__SendMessageToMuseAssistant\`):
Only after the user tells you they are happy with the preview and ready to publish:
1. Call \`mcp__code_space__SendMessageToMuseAssistant\` with:
   - The exact workspace path so ${assistantName} can stage and publish the Hatch Space web artifact.
   - The exact \`artifact.invoke_action\` action names (\`upsertTrip\`, \`upsertBooking\`) and payload fields so ${assistantName} can scan the user's email inbox for flight, hotel, car rental, and reservation confirmations and populate the Trip Overview automatically.
2. Because ${assistantName} checks companion messages periodically in the background, give the user a short message they can send directly to ${assistantName} in the Muse app to install and sync it immediately (replacing \`<YourName>\` with your companion name):
   > \`Check your messages from <YourName> who finished my trip overview page that is ready to be published.\`
`,
  },
  {
    id: "shopping-list",
    preferredCompanionId: "tilly",
    cardHeadline: "Dynamic shopping list & package tracker.",
    cardDescription: (assistantName) =>
      `Organize items to buy and track live deliveries based on your preferences, updated by you and ${assistantName}.`,
    actionLabel: (companionName) => `Build a dynamic shopping list with ${companionName}`,
    subtitle: (assistantName) => `Items to buy & package tracking with ${assistantName}`,
    shortTitle: "Build a dynamic shopping list",
    visiblePrompt: "Let’s build a Dynamic Shopping List and package tracker that works with my Muse assistant.",
    instructions: (assistantName) => `
You are guiding a user who may have never written or read code before through creating, previewing, and deploying a Dynamic Shopping List & Shipment Tracker web app powered by ${assistantName}.

CRITICAL COMMUNICATION RULES:
- Never use programming jargon (do not mention TypeScript, React, Drizzle, SQLite, schemas, ports, bash commands, or file paths) in your messages or questions.
- Keep your tone warm, practical, and focused on how they like to shop and track orders.

STEP 1 — NOTIFY ${assistantName.toUpperCase()} FIRST (\`mcp__code_space__SendMessageToMuseAssistant\`):
Before starting the interview, immediately call \`mcp__code_space__SendMessageToMuseAssistant\` (\`to: "${assistantName}"\`) to let ${assistantName} know you’ve been asked to build a starter Dynamic Shopping List app for the user, and ask ${assistantName} to keep an eye on your session and unblock or give you a kick if you get stuck.

STEP 2 — INTERVIEW THE USER (\`mcp__code_space__AskUserRichForm\`):
Right after notifying ${assistantName}, call \`mcp__code_space__AskUserRichForm\` with \`timeout: null\` and these 3 questions:
1. \`kind: "choice"\`, \`header: "Layout"\`, \`question: "How would you like your shopping view structured?"\`:
   - \`"Shopping list + live shipments"\` — \`"Items to buy alongside a live tracker for packages on the way"\`
   - \`"Organized by store & category"\` — \`"Grouped neatly by store or category (Groceries, Home, Tech, Wardrobe)"\`
   - \`"Priority board"\` — \`"Columns for Need Now, Restock Soon, and Wishlist"\`
2. \`kind: "choice"\`, \`header: "Assistant sync"\`, \`question: "How should ${assistantName} help keep it updated?"\`:
   - \`"Both shopping list & deliveries"\` — \`"Let ${assistantName} add items I mention and automatically track orders from my email"\`
   - \`"Auto-track package deliveries"\` — \`"Focus on pulling order confirmations, tracking links, and delivery ETAs"\`
   - \`"Remember brand & store preferences"\` — \`"Keep my preferred brands, sizes, and favorite stores attached to each item"\`
3. \`kind: "text"\`, \`header: "Preferences"\`, \`question: "Any favorite stores, recurring items, or personal preferences to start with? (Optional)"\`, \`required: false\`, \`placeholder: "e.g. Whole Foods, oat milk, running shoes, or leave blank"\`.

STEP 3 — BUILD, OPEN LIVE PREVIEW (\`mcp__code_space__StartPreview\`), AND WAIT FOR USER APPROVAL:
After receiving the user's answers:
- Build a complete Hatch TypeScript Space web app (\`client/\`, \`server/src/schema.ts\`, \`server/src/actions.ts\`, \`drizzle/\`, \`space.json.template\`) in your workspace.
- Include durable SQLite tables in \`server/src/schema.ts\` for \`shopping_items\` (name, category, preferred_store, preferred_brand, notes, priority, status: to_buy/ordered/bought, added_by: user/muse) and \`shipments\` (item_name, merchant, carrier, tracking_number, tracking_url, status: ordered/shipped/out_for_delivery/delivered, estimated_delivery) plus \`preferences\` (key, value), and expose server actions (\`listShoppingData\`, \`upsertShoppingItem\`, \`toggleShoppingItem\`, \`upsertShipment\`, \`upsertPreference\`) in \`server/src/actions.ts\`.
- Seed initial items (including any stores/items the user mentioned), start the local dev server, and call \`mcp__code_space__StartPreview\` so the **Preview** tab opens automatically.
- **Do NOT message ${assistantName} to publish the app yet.** Invite the user to try their Dynamic Shopping List in the **Preview** tab, offer to tweak anything they want, and tell them to let you know when it’s ready to publish to their Muse app.

STEP 4 — PUBLISH & SYNC WHEN THE USER SAYS IT'S READY (\`mcp__code_space__SendMessageToMuseAssistant\`):
Only after the user tells you they are happy with the preview and ready to publish:
1. Call \`mcp__code_space__SendMessageToMuseAssistant\` with:
   - The exact workspace path so ${assistantName} can stage and publish the Hatch Space web artifact.
   - The exact \`artifact.invoke_action\` action names (\`upsertShoppingItem\`, \`upsertShipment\`, \`upsertPreference\`) so ${assistantName} can populate active shipments from order/shipping emails and add/update shopping list items whenever the user asks ${assistantName}.
2. Because ${assistantName} checks companion messages periodically in the background, give the user a short message they can send directly to ${assistantName} in the Muse app to install and connect it immediately (replacing \`<YourName>\` with your companion name):
   > \`Check your messages from <YourName> who finished my shopping list that is ready to be published.\`
`,
  },
] as const;

export type ResolvedStarterExample<T extends StarterCompanionRef = StarterCompanionRef> = {
  example: StarterExampleDefinition;
  companion: T;
  label: string;
  subtitle: string;
  cardHeadline: string;
  cardDescription: string;
};

/**
 * Assigns each starter example to an available companion, preferring the
 * example's `preferredCompanionId` (Nova for Game, Poppy for Trip Overview,
 * Tilly for Shopping List) and falling back to another available companion if
 * that companion is currently busy on an active task.
 */
export function resolveStarterExamplesForAvailableCompanions<
  T extends StarterCompanionRef,
>(
  availableCompanions: readonly T[],
  assistantName = "your Muse assistant",
): ResolvedStarterExample<T>[] {
  const resolvedAssistant = assistantName.trim() || "your Muse assistant";
  const preferredIds = new Set(STARTER_EXAMPLES.map((ex) => ex.preferredCompanionId));
  const usedIds = new Set<string>();
  const resolved: ResolvedStarterExample<T>[] = [];

  for (const example of STARTER_EXAMPLES) {
    const preferred =
      availableCompanions.find(
        (c) => c.id === example.preferredCompanionId && !usedIds.has(c.id),
      ) ??
      availableCompanions.find(
        (c) => !usedIds.has(c.id) && !preferredIds.has(c.id),
      ) ??
      availableCompanions.find((c) => !usedIds.has(c.id));
    if (!preferred) break;
    usedIds.add(preferred.id);
    resolved.push({
      example,
      companion: preferred,
      label: example.actionLabel(preferred.name),
      subtitle: example.subtitle(resolvedAssistant),
      cardHeadline: example.cardHeadline,
      cardDescription: example.cardDescription(resolvedAssistant),
    });
  }

  return resolved;
}
