import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { OwnerActionCard } from "@/lib/owner-actions";
import { isPushedSourceId } from "@/lib/v2/source-events";
import { ingestSourceEvents } from "@/server/v2/ingest";
import { rykasCardsToEvents } from "@/server/v2/sources/adapters";
import { createV2TestDb } from "./helpers/v2-db";

// FIXTURE DATA ONLY. The Close Desk on the Rykas PC pushes one RYKAS task per month ("monthly-close:YYYY-MM",
// counts only) while syncRykas pulls Agent HQ's Rykas cards under the same system. These tests pin that the pull
// never sweeps the pushed tasks and that a push never counts as the pull's sync.

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, feed: { status: "EMPTY", cards: [] as unknown[] } }));
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, {
    get: (_target, prop) => {
      const value = (state.db as unknown as Record<string | symbol, unknown>)[prop];
      return typeof value === "function" ? value.bind(state.db) : value;
    }
  })
}));
vi.mock("@/server/today-feed/rykas-feed", () => ({ loadRykasFeed: vi.fn(async () => state.feed) }));

const { syncRykas } = await import("@/server/v2/sources/sync");
const { POST } = await import("@/app/api/v2/ingest/route");

const TOKEN = "t".repeat(32);
// Fixed clock: RyanOS ignores a source event older than the task's last observation, so the sweep must come later.
const T0 = new Date("2026-12-16T09:00:00.000Z");
const T1 = new Date("2026-12-16T10:00:00.000Z");
let userId: string;
let cleanup: () => Promise<void>;

const closeEvent = (month: string, count: number) => ({
  version: 1, system: "RYKAS", sourceId: `monthly-close:${month}`, kind: "ACTION", state: count ? "OPEN" : "RESOLVED",
  title: `${month} close: ${count} items waiting on you`, doneWhen: "Every item is answered in the Close Desk on the PC",
  dueAt: null, expiresAt: null, durationMinutes: 60, workContext: "DESK", url: null,
  projectKey: "rykas-close:2026", projectName: "Rykas monthly close",
  details: "Files to drop: 6. Decisions: 5. Matches: 4. Duplicates to check: 0.", observedAt: T0.toISOString()
});

const card = (id: string, title: string): OwnerActionCard => ({
  id, title, area: "RYKAS", kind: "BUY_REVIEW", whyNow: "fixture", minutes: 15, dueAt: null,
  href: "https://supplier.example/x", external: true, source: "fixture"
});

const post = (body: unknown) => POST(new Request("https://ryanos.example/api/v2/ingest", {
  method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body)
}));

const task = (sourceId: string) => state.db.executionTask.findFirstOrThrow({ where: { userId, integrationSourceKey: `RYKAS:${sourceId}` } });
const rykasSync = () => state.db.sourceSync.findUnique({ where: { userId_sourceSystem: { userId, sourceSystem: "RYKAS" } } });

beforeAll(async () => {
  ({ db: state.db, userId, cleanup } = await createV2TestDb("rykas-close"));
  process.env.RYANOS_INGEST_TOKENS = JSON.stringify({ RYKAS: TOKEN });
}, 60_000);
afterAll(async () => {
  delete process.env.RYANOS_INGEST_TOKENS;
  await cleanup();
});
afterEach(async () => {
  await state.db.sourceSync.deleteMany({ where: { userId } });
});

describe("Rykas monthly close feed", () => {
  it("only monthly-close keys count as pushed", () => {
    expect(isPushedSourceId("RYKAS", "monthly-close:2026-11")).toBe(true);
    expect(isPushedSourceId("RYKAS", "rykas:opportunity:US:B000000001")).toBe(false);
    expect(isPushedSourceId("EBAY", "monthly-close:2026-11")).toBe(false);
  });

  it("a push of monthly-close counts is stored but does not mark the Agent HQ Rykas reading as synced", async () => {
    const res = await post({ events: [closeEvent("2026-10", 35), closeEvent("2026-11", 15)] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ system: "RYKAS", accepted: 2, rejected: 0 });
    expect(await task("monthly-close:2026-11")).toMatchObject({ sourceState: "OPEN", status: "NOT_STARTED" });
    expect(await rykasSync()).toBeNull();
  });

  it("any other RYKAS push still records the sync as before", async () => {
    const res = await post({ events: rykasCardsToEvents([card("rykas:opportunity:US:B000000009", "Review buy: Item Z")], T0) });
    expect(res.status).toBe(200);
    expect(await rykasSync()).toMatchObject({ status: "OK" });
  });

  it("a fresh Agent HQ reading marks its own absent cards GONE but never the monthly-close tasks", async () => {
    await ingestSourceEvents(userId, [closeEvent("2026-09", 22)], state.db);
    await ingestSourceEvents(userId, rykasCardsToEvents([card("rykas:opportunity:US:B000000001", "Review buy: Item A")], T0), state.db);
    state.feed = { status: "EMPTY", cards: [] };
    await syncRykas(userId, state.db, T1);
    expect(await task("rykas:opportunity:US:B000000001")).toMatchObject({ sourceState: "GONE" });
    for (const month of ["2026-09", "2026-10", "2026-11"]) {
      expect(await task(`monthly-close:${month}`)).toMatchObject({ sourceState: "OPEN", status: "NOT_STARTED" });
    }
  });
});
