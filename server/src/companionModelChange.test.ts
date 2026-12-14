import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Actions } from "./actions";
import * as schema from "./schema";

const change = Actions.setCompanionModel.handler;

test("card changes persist per companion and only affect subsequent turns on the same pilot session", async () => {
  const sqlite = new Database(":memory:");
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: new URL("../../drizzle", import.meta.url).pathname });
  const ctx = {
    db: () => db,
    invalidateQueries: () => {},
    executePrivileged: async () => ({ baseUrl: "https://pilot.invalid" }),
  } as unknown as Parameters<typeof change>[0];
  const turns: unknown[] = [];
  const mockFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).endsWith("/models")) return Response.json({ models: [
      { modelId: "provider/one", isDefault: true }, { modelId: "provider/two" },
    ] });
    const body = JSON.parse(String(init?.body));
    turns.push({ path: new URL(String(url)).pathname, ...body });
    return Response.json({ turnId: "turn", admitMs: 1, modelSwitched: true, modelId: body.modelId });
  };
  const pilot = spyOn(globalThis, "fetch").mockImplementation(Object.assign(mockFetch, { preconnect: fetch.preconnect }));
  try {
    await db.insert(schema.customCompanions).values({ id: "fern", name: "Fern", iconId: "custom", modelId: "provider/one" });
    await db.insert(schema.sessions).values([
      { id: "active", title: "Poppy", status: "running", prompt: "first", pilotSessionId: "p1", modelId: "provider/one" },
      { id: "past", title: "Fern", status: "succeeded", archived: true, prompt: "older", pilotSessionId: "p2", modelId: "provider/one" },
    ]);
    const before = await db.select().from(schema.sessions);
    for (const companion_id of ["fern", "poppy"]) {
      expect(await change(ctx, { companion_id, model_id: "provider/two" })).toEqual({ error: null });
      expect((await change(ctx, { companion_id, model_id: "unapproved" })).error).toBeTruthy();
    }
    expect(await db.select().from(schema.sessions)).toEqual(before);
    expect(turns).toHaveLength(0);
    const roster = await Actions.listCustomCompanions.handler(ctx, {});
    expect(roster.overrides).toEqual([{ companionId: "poppy", modelId: "provider/two" }]);
    expect(roster.companions[0]?.model_id).toBe("provider/two");
    const send = () => Actions.sendInput.handler(ctx, { session_id: "active", content: "next" });
    expect(await send()).toMatchObject({ ok: true });
    expect(await change(ctx, { companion_id: "poppy", model_id: "pi-default" })).toEqual({ error: null });
    expect((await Actions.listCustomCompanions.handler(ctx, {})).overrides).toEqual([]);
    expect(await send()).toMatchObject({ ok: true });
    expect(await Actions.continueSession.handler(ctx, { session_id: "past", content: "resume", resume: true })).toMatchObject({ ok: true });
    expect(turns).toMatchObject([
      { path: "/sessions/p1/turns", modelId: "provider/two", ifBusy: "queue", reasoningEffort: "high" },
      { path: "/sessions/p1/turns", modelId: "pi-default" },
      { path: "/sessions/p2/turns", modelId: "provider/two" },
    ]);
  } finally {
    pilot.mockRestore();
    sqlite.close();
  }
});
