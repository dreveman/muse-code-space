import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Actions } from "./actions";
import * as schema from "./schema";

const { handler: remove, request } = Actions.removeCustomCompanion;

function withDatabase(run: (db: ReturnType<typeof createDb>, ctx: Parameters<typeof remove>[0], refreshes: unknown[]) => Promise<void>) {
  const sqlite = new Database(":memory:");
  const db = createDb(sqlite);
  const refreshes: unknown[] = [];
  const ctx = {
    db: () => db,
    invalidateQueries: (options: unknown) => { refreshes.push(options); },
  } as unknown as Parameters<typeof remove>[0];
  return run(db, ctx, refreshes).finally(() => sqlite.close());
}

function createDb(sqlite: Database) {
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: new URL("../../drizzle", import.meta.url).pathname });
  return db;
}

const fern = { id: "custom-fern", name: "Fern", iconId: "custom" };

test("removing a custom companion leaves archived tasks and their output intact", () => withDatabase(async (db, ctx, refreshes) => {
  await db.insert(schema.customCompanions).values([fern, { ...fern, id: "custom-oak", name: "Oak" }]);
  await db.insert(schema.sessions).values({ id: "past", title: "Fern", prompt: "Hello", archived: true });
  await db.insert(schema.outputEvents).values({ sessionId: "past", kind: "stdout", content: "Hello from Fern" });
  const tasks = await db.select().from(schema.sessions);
  const output = await db.select().from(schema.outputEvents);

  expect(await remove(ctx, request.parse({ id: fern.id }))).toEqual({ ok: true, error: null });
  expect((await db.select().from(schema.customCompanions)).map((row) => row.id)).toEqual(["custom-oak"]);
  expect(await db.select().from(schema.sessions)).toEqual(tasks);
  expect(await db.select().from(schema.outputEvents)).toEqual(output);
  expect(refreshes).toEqual([{ queryKeys: [["custom-companions"], ["companion-statistics"]] }]);
}));

test("removal rejects built-ins, unknown IDs, and a companion with an unarchived task", () => withDatabase(async (db, ctx, refreshes) => {
  await db.insert(schema.customCompanions).values(fern);
  await db.insert(schema.sessions).values({ id: "open", title: " fern ", prompt: "Hello", status: "succeeded" });

  expect(await remove(ctx, { id: "poppy" })).toMatchObject({ ok: false, error: expect.stringContaining("Built-in") });
  expect(await remove(ctx, { id: "missing" })).toMatchObject({ ok: false, error: expect.stringContaining("not found") });
  expect(await remove(ctx, { id: fern.id })).toMatchObject({ ok: false, error: expect.stringContaining("Archive or reassign") });
  expect((await db.select().from(schema.customCompanions)).map((row) => row.id)).toEqual([fern.id]);
  expect(refreshes).toEqual([]);
}));
