import { test } from "node:test";
import assert from "node:assert/strict";
import { companionModelAccess, orderCompanionsByAccess, PI_DEFAULT_MODEL } from "./companionModels.ts";

const preferred = { model: { preferredId: "one/shared-model", ifUnavailable: "unavailable" } };
const fallback = { model: { preferredId: PI_DEFAULT_MODEL, ifUnavailable: "unavailable" } };

test("a companion's explicit model never falls back to another provider", () => {
  assert.deepEqual(companionModelAccess(preferred, [{ id: "two/shared-model" }]), { status: "unavailable" });
  assert.deepEqual(companionModelAccess(preferred, [{ id: "one/shared-model" }]), { status: "ready", modelId: "one/shared-model" });
});

test("unknown access does not stop users queuing a start; a confirmed empty catalog does", () => {
  assert.equal(companionModelAccess(preferred, undefined).status, "ready");
  assert.deepEqual(companionModelAccess(fallback, undefined), { status: "ready", modelId: PI_DEFAULT_MODEL });
  assert.deepEqual(companionModelAccess(fallback, [{ id: "any/model" }]), { status: "ready", modelId: PI_DEFAULT_MODEL });
  assert.deepEqual(companionModelAccess(fallback, []), { status: "unavailable" });
  assert.deepEqual(orderCompanionsByAccess([preferred, fallback], [{ id: "any/model" }]), [fallback, preferred]);
});

test("computed stats for the built-in roster", async () => {
  const { computeCompanionStats } = await import("./companionModels.ts");
  assert.deepEqual(computeCompanionStats("muse-spark-1.3", "medium"), { speed: 3, thoughtfulness: 2, creativity: 2, initiative: 4 });
  assert.deepEqual(computeCompanionStats("muse-spark-1.3", "low"), { speed: 4, thoughtfulness: 1, creativity: 2, initiative: 4 });
  assert.deepEqual(computeCompanionStats("muse-spark-1.3", "xhigh"), { speed: 2, thoughtfulness: 3, creativity: 2, initiative: 3 });
  assert.deepEqual(computeCompanionStats("muse-wonder-1.0", "medium"), { speed: 2, thoughtfulness: 4, creativity: 4, initiative: 5 });
  assert.deepEqual(computeCompanionStats("muse-wonder-full-1.0", "max"), { speed: 1, thoughtfulness: 5, creativity: 5, initiative: 2 });
});

test("unknown models fall back to family or neutral parameters", async () => {
  const { computeCompanionStats } = await import("./companionModels.ts");
  assert.deepEqual(computeCompanionStats("muse-wonder-9.9", "high"), computeCompanionStats("muse-wonder-1.0", "high"));
  assert.deepEqual(computeCompanionStats("muse-wonder-full-2.0", "low"), computeCompanionStats("muse-wonder-full-1.0", "low"));
  const neutral = computeCompanionStats("some-future-model", "medium");
  assert.deepEqual(neutral, { speed: 1, thoughtfulness: 3, creativity: 3, initiative: 4 });
  assert.deepEqual(computeCompanionStats("muse-spark-1.3", "bogus-effort"), computeCompanionStats("muse-spark-1.3", "medium"));
  for (const stats of [neutral, computeCompanionStats("x", "max"), computeCompanionStats("x", "minimal")]) {
    for (const value of Object.values(stats)) assert.ok(value >= 1 && value <= 5);
  }
});
