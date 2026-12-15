import test from "node:test";
import assert from "node:assert/strict";
import {
  cylinderCeilingForMemory,
  describeCylinderCeiling,
  MEMORY_RESERVED_BYTES,
  MemoryHold,
  resolveMemoryPerCylinderBytes,
} from "../src/memory-guard.js";

const GIB = 1024 ** 3;

test("the pool is never larger than the machine's memory holds, after what the system keeps", () => {
  const per = resolveMemoryPerCylinderBytes({});
  assert.equal(per, 1.5 * GIB, "1.5 GB each by default");
  // What an 8 GB machine reports: a little under 7.6 GB.
  assert.equal(cylinderCeilingForMemory(8_074_297_344, per), 3);
  assert.equal(cylinderCeilingForMemory(16 * GIB, per), 9);
  assert.equal(cylinderCeilingForMemory(64 * GIB, per), 41);
  assert.equal(cylinderCeilingForMemory(3 * GIB, per), 1, "a small machine still works, one thing at a time");
  assert.equal(cylinderCeilingForMemory(MEMORY_RESERVED_BYTES, per), 1);
  assert.equal(cylinderCeilingForMemory(8 * GIB, 0), Number.POSITIVE_INFINITY, "0 turns it off");
  assert.equal(resolveMemoryPerCylinderBytes({ memory_per_cylinder_gb: 0 }), 0);
  assert.equal(resolveMemoryPerCylinderBytes({ memory_per_cylinder_gb: 2 }), 2 * GIB);
});

test("a pool larger than memory holds is cut to fit, and the log says why", () => {
  const cut = describeCylinderCeiling({ requested: 6, totalBytes: 8_074_297_344, perCylinderBytes: 1.5 * GIB });
  assert.equal(cut.cylinders, 3);
  assert.match(cut.note ?? "", /^6 asked for, but this machine's 7\.5 GB of memory holds 3 at 1\.5 GB each, after 2(\.0)? GB for the system \(memory_per_cylinder_gb\)$/);
  assert.deepEqual(
    describeCylinderCeiling({ requested: 3, totalBytes: 8_074_297_344, perCylinderBytes: 1.5 * GIB }),
    { cylinders: 3, note: undefined },
  );
  assert.deepEqual(describeCylinderCeiling({ requested: 6, totalBytes: 4 * GIB, perCylinderBytes: 0 }), { cylinders: 6, note: undefined });
});

test("new work is held while less memory is to be had than one more session takes, and the change is said once", async () => {
  let available = 4 * GIB;
  const hold = new MemoryHold(async () => available, 1.5 * GIB);
  // Read afresh each time: an assertion on it would otherwise narrow its type for good.
  const active = () => hold.active;
  assert.equal(await hold.check(), undefined);
  assert.equal(active(), undefined);

  available = 1 * GIB;
  assert.equal(await hold.check(), "held");
  assert.deepEqual(active(), { availableBytes: 1 * GIB, minAvailableBytes: 1.5 * GIB });
  available = 1.2 * GIB;
  assert.equal(await hold.check(), undefined, "still held, said once");
  assert.equal(active()?.availableBytes, 1.2 * GIB, "the latest reading");

  available = 2 * GIB;
  assert.equal(await hold.check(), "released");
  assert.equal(active(), undefined);
});

test("a reading that cannot be taken never holds work, and 0 turns the hold off", async () => {
  const unreadable = new MemoryHold(async () => { throw new Error("no vm_stat"); }, 1.5 * GIB);
  assert.equal(await unreadable.check(), undefined);
  assert.equal(unreadable.active, undefined);
  const zero = new MemoryHold(async () => 0, 1.5 * GIB);
  assert.equal(await zero.check(), undefined);
  const off = new MemoryHold(async () => 1, 0);
  assert.equal(await off.check(), undefined);
  assert.equal(off.active, undefined);
});
