import test from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { EventEmitter, type DashboardEventType } from "../src/event-emitter.js";
import type { MemberReport, PlatformClient } from "../src/fleet/platform-client.js";
import { GATHER_MS, MAX_BATCH, PROMPT_EVENTS, PROMPT_MS, Uplink } from "../src/fleet/uplink.js";
import { cachedEvents, relayEvents } from "../src/platform/relay.js";
import { BATCH_WRITE_MAX, DynamoTable, type Row } from "../src/platform/store.js";
import type { MemberAck } from "../src/shared/protocol.js";
import type { WireEvent } from "../src/shared/replay-cache.js";
import { call, enrollMachine, event, testPlatform } from "./platform-helpers.js";

// A fleet member's events, gathered into few posts, and a post's events
// written in few calls. Measured on 2026-12-06: one machine posted about 2,900
// times an hour, nearly every post a single event, and every post a Lambda
// call and a write of the member's row.

const ACK: MemberAck = { ok: true, release: null, configVersion: "1" };

/** A platform client that only remembers what it was sent; `hold` keeps a post on its way until released. */
function fakeClient() {
  const posts: WireEvent[][] = [];
  let beats = 0;
  let held: Array<() => void> | null = null;
  const client = {
    lastRoundTripMs: null,
    async events(_report: MemberReport, events: readonly WireEvent[]): Promise<MemberAck> {
      posts.push([...events]);
      if (held) await new Promise<void>((resolve) => held!.push(resolve));
      return ACK;
    },
    async beat(): Promise<MemberAck> {
      beats++;
      return ACK;
    },
  } as unknown as PlatformClient;
  return {
    client,
    posts,
    beats: () => beats,
    hold() { held = []; },
    release() { const waiting = held ?? []; held = null; waiting.forEach((resolve) => resolve()); },
  };
}

function uplinkOf(client: PlatformClient, emitter: EventEmitter, gather: { promptMs: number; gatherMs: number }) {
  const uplink = new Uplink({
    client, emitter, wsUrl: "", token: "t", boot: "b1", commit: null,
    onAck: () => undefined, onPush: () => undefined, onUnenrolled: () => undefined, log: () => undefined,
    heartbeatMs: 60_000,
    ...gather,
  });
  uplink.start();
  return uplink;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const emit = (emitter: EventEmitter, type: string, data: Record<string, unknown> = {}) => emitter.emit(type as DashboardEventType, data);

test("a real member gathers for a quarter-minute and sends what a person waits on within a second", () => {
  assert.equal(GATHER_MS, 15_000);
  assert.equal(PROMPT_MS, 1_000);
  for (const type of ["workflow-approval", "work-hold", "action-error", "app-shutdown"]) assert.ok(PROMPT_EVENTS.has(type), type);
  for (const type of ["log-message", "system-update", "usage-update", "lifecycle-update"]) assert.ok(!PROMPT_EVENTS.has(type), type);
});

test("events that trickle in are gathered into one post, in the order they happened", async (t) => {
  const fake = fakeClient();
  const emitter = new EventEmitter();
  const uplink = uplinkOf(fake.client, emitter, { promptMs: 20, gatherMs: 300 });
  t.after(() => uplink.stop());

  for (let i = 0; i < 5; i++) {
    emit(emitter, "log-message", { message: `line ${i}` });
    await sleep(30);
  }
  assert.equal(fake.posts.length, 0, "nothing is sent before the window closes");
  await sleep(300);
  assert.equal(fake.posts.length, 1);
  assert.deepEqual(fake.posts[0]!.map((e) => e.data["message"]), ["line 0", "line 1", "line 2", "line 3", "line 4"]);
});

test("an event a person is waiting on goes at once, and takes what was gathered before it", async (t) => {
  const fake = fakeClient();
  const emitter = new EventEmitter();
  const uplink = uplinkOf(fake.client, emitter, { promptMs: 20, gatherMs: 5_000 });
  t.after(() => uplink.stop());

  emit(emitter, "log-message", { message: "before" });
  emit(emitter, "workflow-approval", { repo: "acme/widgets" });
  await sleep(150);
  assert.equal(fake.posts.length, 1);
  assert.deepEqual(fake.posts[0]!.map((e) => e.type), ["log-message", "workflow-approval"]);
});

test("a full batch is sent without waiting for the window", async (t) => {
  const fake = fakeClient();
  const emitter = new EventEmitter();
  const uplink = uplinkOf(fake.client, emitter, { promptMs: 5_000, gatherMs: 5_000 });
  t.after(() => uplink.stop());

  for (let i = 0; i < MAX_BATCH; i++) emit(emitter, "log-message", { message: `line ${i}` });
  await sleep(100);
  assert.equal(fake.posts.length, 1);
  assert.equal(fake.posts[0]!.length, MAX_BATCH);
});

test("what arrives while a post is on its way waits for its own window, not the post's", async (t) => {
  const fake = fakeClient();
  const emitter = new EventEmitter();
  const uplink = uplinkOf(fake.client, emitter, { promptMs: 20, gatherMs: 250 });
  t.after(() => uplink.stop());

  fake.hold();
  emit(emitter, "action-error", { message: "first" });
  await sleep(80);
  assert.equal(fake.posts.length, 1);
  emit(emitter, "log-message", { message: "during" });
  fake.release();
  await sleep(80);
  assert.equal(fake.posts.length, 1, "the late event is not sent straight after the post it missed");
  await sleep(300);
  assert.equal(fake.posts.length, 2);
  assert.deepEqual(fake.posts[1]!.map((e) => e.data["message"]), ["during"]);
});

test("stopping sends everything gathered, whatever its window", async () => {
  const fake = fakeClient();
  const emitter = new EventEmitter();
  const uplink = uplinkOf(fake.client, emitter, { promptMs: 60_000, gatherMs: 60_000 });
  emit(emitter, "log-message", { message: "one" });
  emit(emitter, "system-update", { cpu: 1 });
  await uplink.stop();
  assert.deepEqual(fake.posts.flat().map((e) => e.data["message"] ?? e.type), ["one", "system-update"]);
});

test("a steady trickle costs a tenth of the calls it did, or less", async (t) => {
  // The measured member's rate, scaled down: an event about every 1.2 s, with a
  // reading of the machine every 15 s among them, is an event every 12 ms with
  // the window scaled by the same hundred.
  const fake = fakeClient();
  const emitter = new EventEmitter();
  const uplink = uplinkOf(fake.client, emitter, { promptMs: 10, gatherMs: GATHER_MS / 100 });
  t.after(() => uplink.stop());

  const events = 250;
  for (let i = 0; i < events; i++) {
    emit(emitter, i % 12 === 0 ? "system-update" : "log-message", { message: `line ${i}` });
    await sleep(12);
  }
  await uplink.stop();
  assert.equal(fake.posts.flat().length, events, "nothing is lost");
  assert.ok(fake.posts.length <= events / 10, `${fake.posts.length} posts for ${events} events`);
});

// ── The platform's side ─────────────────────────────────────────────────────

test("a post's cache rows are written together, one call however many keys", async () => {
  const t = testPlatform();
  const writes: Array<{ puts: number; deletes: number }> = [];
  let inWriteAll = false;
  const writeAll = t.table.writeAll.bind(t.table);
  t.table.writeAll = async (puts, deletes) => {
    writes.push({ puts: puts.length, deletes: deletes.length });
    inWriteAll = true;
    try { await writeAll(puts, deletes); } finally { inWriteAll = false; }
  };
  let singles = 0;
  const put = t.table.put.bind(t.table);
  t.table.put = async (row, options) => { if (!inWriteAll && row.PK.startsWith("CACHE#")) singles++; return put(row, options); };

  const events = [
    event("usage-update", { status: "ok", n: 1 }),
    event("usage-update", { status: "ok", n: 2 }),
    event("disk-space", { freeBytes: 1 }),
    event("log-message", { message: "history is not kept" }),
  ];
  await relayEvents(t.p, "m1", events as WireEvent[]);
  assert.deepEqual(writes, [{ puts: 2, deletes: 0 }]);
  assert.equal(singles, 0);
  const cached = await cachedEvents(t.p, "m1");
  assert.equal(cached.find((e) => e.type === "usage-update")?.data["n"], 2, "the last under a key is the one kept");
});

test("a member on an older commit, posting one event at a time, is still taken", async () => {
  const t = testPlatform();
  const atlas = await enrollMachine(t, "atlas");
  const res = await call(t, "POST", "/fleet/events", { boot: "b1", events: [event("usage-update", { status: "ok" })] }, { token: atlas.token });
  assert.equal(res.status, 200);
  assert.equal((await cachedEvents(t.p, atlas.memberId)).length, 1);
});

/** A DynamoDB that answers BatchWriteItem, leaving unprocessed what `unprocessed` says on each call. */
function fakeDynamo(unprocessed: (call: number, items: unknown[]) => unknown[]) {
  const calls: unknown[][] = [];
  const client = {
    async send(command: { input: { RequestItems: Record<string, unknown[]> } }) {
      const items = command.input.RequestItems["platform"]!;
      calls.push(items);
      const left = unprocessed(calls.length, items);
      return { UnprocessedItems: left.length > 0 ? { platform: left } : {} };
    },
  } as unknown as DynamoDBDocumentClient;
  return { client, calls };
}

test("DynamoDB is written in batches of 25, and what it leaves unprocessed is sent again", async () => {
  const fake = fakeDynamo((call, items) => (call === 1 ? items.slice(0, 3) : []));
  const table = new DynamoTable("platform", fake.client);
  const puts: Row[] = Array.from({ length: 30 }, (_, i) => ({ PK: "CACHE#m1", SK: `k${i}`, event: "{}" }));
  await table.writeAll(puts, [{ PK: "CACHE#m1", SK: "gone" }]);
  const sizes = fake.calls.map((items) => items.length);
  assert.ok(sizes.every((n) => n <= BATCH_WRITE_MAX));
  assert.equal(sizes.reduce((a, b) => a + b, 0), 31 + 3, "every write once, and the three unprocessed again");
  assert.equal(fake.calls.length, 3);
});

test("DynamoDB that never takes a write is not waited on for ever", async () => {
  const fake = fakeDynamo((_call, items) => items);
  const table = new DynamoTable("platform", fake.client);
  await assert.rejects(table.writeAll([{ PK: "CACHE#m1", SK: "k" }], []), /still unprocessed/);
});

test("nothing to write is no call", async () => {
  const fake = fakeDynamo(() => []);
  await new DynamoTable("platform", fake.client).writeAll([], []);
  assert.equal(fake.calls.length, 0);
});
