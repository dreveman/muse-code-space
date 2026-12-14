import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { displayModelLabel } from "./modelLabel.ts";

test("any recognizable family, dotted version and optional variant formats generically", () => {
  assert.equal(displayModelLabel("aurora-spark-2.4-preview"), "Aurora Spark 2.4 (Preview)");
  assert.equal(displayModelLabel("aurora-fire-1.0-contributor"), "Aurora Fire 1.0 (Contributor)");
  assert.equal(displayModelLabel("other-nova-2027.12.2-private-preview"), "Other Nova 2027.12.2 (Private Preview)");
  assert.equal(displayModelLabel("alpha-2.5"), "Alpha 2.5");
});

test("Wonder tiers use the names shown on companion cards", () => {
  assert.equal(displayModelLabel("muse-wonder-1.0"), "Muse Wonder 1.0");
  assert.equal(displayModelLabel("muse-wonder-full-1.0"), "Muse Wonder Full 1.0");
});

test("unrecognized or ambiguous IDs fall back byte-for-byte to the raw value", () => {
  for (const id of ["aurora-spark-latest", "gpt-4o", "aurora-spark-2.4-2.0", "aurora--2.4-preview", "aurora_spark-2.4-preview", "aurora-spark-2.4-", "aurora-spark-2.4/preview", " aurora-spark-2.4-preview ", ""]) {
    assert.equal(displayModelLabel(id), id);
  }
});

test("default model shows active default name without exposing the harness", () => {
  assert.equal(displayModelLabel("pi-default"), "Default");
  assert.equal(displayModelLabel("pi-default", []), "Default");
  assert.equal(
    displayModelLabel("pi-default", [{ id: "openai/gpt-6.2-sol", display_name: "GPT 6.2 Sol (openai)" }]),
    "Default",
  );
  assert.equal(
    displayModelLabel("pi-default", [
      { id: "openai/gpt-6.2-sol", display_name: "GPT 6.2 Sol (openai)", is_default: true },
      { id: "anthropic/claude-opus-4-7", display_name: "Claude Opus 4.7 (anthropic)" },
    ]),
    "Default (GPT 6.2 Sol)",
  );
  assert.equal(
    displayModelLabel("pi-default", [
      { id: "openai/gpt-6.2-preview", display_name: "GPT 6.2 (Preview) (openai)", is_default: true },
    ]),
    "Default (GPT 6.2 (Preview))",
  );
  assert.equal(
    displayModelLabel("openai/gpt-6.2-sol", [
      { id: "openai/gpt-6.2-sol", display_name: "GPT 6.2 Sol (openai)", is_default: true },
    ]),
    "GPT 6.2 Sol (openai)",
  );
});

test("model names stay formatted in companion details and the catalog", () => {
  const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
  const cards = readFileSync(new URL("./Companions.tsx", import.meta.url), "utf8");
  const transcript = readFileSync(new URL("./TranscriptCompanion.tsx", import.meta.url), "utf8");
  assert.ok(cards.includes("displayModelLabel(modelId, models)"));
  assert.ok(cards.includes("<CompanionModelSelect"));
  for (const view of [cards, transcript]) assert.ok(view.includes("<CompanionConfiguration"));
  assert.ok(!app.includes("<CompanionModelSelect"));
  assert.ok(!app.includes('aria-label="Change model and effort"'));
});

test("UI components do not expose the underlying Pi harness name", () => {
  for (const file of [
    "./modelLabel.ts",
    "./CompanionAccess.tsx",
    "./CompanionMenu.tsx",
    "./Companions.tsx",
    "./CreateCompanionCard.tsx",
    "./TranscriptCompanion.tsx",
    "./RenderedToolCodemode.tsx",
    "./codemodePresentation.ts",
    "./App.tsx",
  ]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.ok(!/\bPi\b/.test(src), `${file} should not expose "Pi" in the UI`);
  }
});
