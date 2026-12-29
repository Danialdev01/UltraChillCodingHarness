import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users, type Database } from "@ucch/db";
import { openTestDatabase, TEST_DATABASE_AVAILABLE, type TestDatabase } from "../runs/test-db.js";
import { DrizzleNodeStore, type DeviceSignInInfo } from "./store.js";

/** The approval of a server against a real database (plan17 Phase 4): the kind is checked in the same statement that spends the code. */
describe.skipIf(!TEST_DATABASE_AVAILABLE)("a server's sign-in in the database", () => {
  let test: TestDatabase;
  let db: Database;
  let userId: string;
  beforeAll(async () => {
    test = await openTestDatabase();
    db = test.db;
    const [user] = await db.insert(users).values({ login: "admin" }).returning({ id: users.id });
    userId = user!.id;
  }, 120_000);
  afterAll(() => test?.close());

  const device = (kind?: "server" | "personal"): DeviceSignInInfo => ({ name: "vps-1", label: "Debian", os: "linux", arch: "x64", hostname: null, appVersion: "1", shellVersion: null, ip: "192.0.2.1", ...(kind ? { kind } : {}) });
  const key = (n: number) => Buffer.alloc(32, n).toString("base64");

  it("registers a server only for a caller that says it is one, once", async () => {
    const store = new DrizzleNodeStore(db);
    const s = await store.startDeviceSignIn({ publicKey: key(1), device: device("server"), ttlMs: 60_000 });
    expect((await store.findDeviceSignIn(s.userCode))?.device.kind).toBe("server");
    expect(await store.approveDeviceSignIn(s.userCode, userId)).toBeNull();
    const both = await Promise.all([store.approveDeviceSignIn(s.userCode, userId, "server"), store.approveDeviceSignIn(s.userCode, userId, "server")]);
    expect(both.filter(Boolean)).toEqual([expect.objectContaining({ kind: "server", ownerUserId: null, availability: "always_on", name: "vps-1" })]);
    expect(await store.claimDeviceSignIn(s.deviceCode)).toMatchObject({ status: "approved" });
    expect(await store.claimDeviceSignIn(s.deviceCode)).toBeNull();
    expect(await store.listOwnedNodes(userId)).toEqual([]);
  });

  it("still registers a computer for the person who approves it", async () => {
    const store = new DrizzleNodeStore(db);
    const s = await store.startDeviceSignIn({ publicKey: key(2), device: device(), ttlMs: 60_000 });
    expect(await store.approveDeviceSignIn(s.userCode, userId, "server")).toBeNull();
    expect(await store.approveDeviceSignIn(s.userCode, userId)).toMatchObject({ kind: "personal", ownerUserId: userId, availability: "intermittent" });
  });
});
