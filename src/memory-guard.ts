import { formatBytes } from "./fs-utils.js";

/**
 * Keeping the engine pool inside the machine's memory.
 *
 * Every cylinder at work runs a Claude Code session, and every session runs
 * what Claude runs — installs, builds, test suites — so a session at its
 * height takes a gigabyte or two. A pool larger than the machine's memory
 * holds does not run slower: it runs out. On 2026-12-03 one fleet member with
 * 8 GB and six cylinders did, with its swap full. The kernel's out-of-memory
 * killer took the desktop's session bus down with what it killed, and what
 * followed filled the disk.
 *
 * So the pool is never larger than the machine's memory holds, less what the
 * system and its desktop keep for themselves (`cylinderCeilingForMemory`).
 * And no new work starts while there is less memory to be had than one more
 * session takes (`MemoryHold`). Work already under way carries on.
 */

const GIB = 1024 ** 3;

/** Memory the system and its desktop keep for themselves, never counted toward cylinders. */
export const MEMORY_RESERVED_BYTES = 2 * GIB;

/** The default `memory_per_cylinder_gb`. */
export const DEFAULT_MEMORY_PER_CYLINDER_GB = 1.5;

/** `memory_per_cylinder_gb` in bytes; 0 turns the memory guard off. */
export function resolveMemoryPerCylinderBytes(config: { memory_per_cylinder_gb?: number }): number {
  return Math.round((config.memory_per_cylinder_gb ?? DEFAULT_MEMORY_PER_CYLINDER_GB) * GIB);
}

/**
 * The most cylinders a machine with `totalBytes` of memory can work at once,
 * at `perCylinderBytes` each after what the system keeps. Never fewer than one,
 * so that a small machine still works, one thing at a time. Infinity when
 * `perCylinderBytes` is 0: the guard is off.
 */
export function cylinderCeilingForMemory(totalBytes: number, perCylinderBytes: number): number {
  if (perCylinderBytes <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(1, Math.floor((totalBytes - MEMORY_RESERVED_BYTES) / perCylinderBytes));
}

/** What the pool will be on this machine, and why, said the way the log says it. */
export function describeCylinderCeiling(options: {
  requested: number;
  totalBytes: number;
  perCylinderBytes: number;
}): { cylinders: number; note: string | undefined } {
  const ceiling = cylinderCeilingForMemory(options.totalBytes, options.perCylinderBytes);
  if (options.requested <= ceiling) return { cylinders: options.requested, note: undefined };
  return {
    cylinders: ceiling,
    note:
      `${options.requested} asked for, but this machine's ${formatBytes(options.totalBytes)} of memory holds ` +
      `${ceiling} at ${formatBytes(options.perCylinderBytes)} each, after ${formatBytes(MEMORY_RESERVED_BYTES)} ` +
      `for the system (memory_per_cylinder_gb)`,
  };
}

export interface MemoryReading {
  availableBytes: number;
  /** The least there must be to start more work: one cylinder's worth. */
  minAvailableBytes: number;
}

/**
 * Holds new work while there is less memory to be had than one more Claude
 * session takes. Shared by every engine: each reads it before planning, and a
 * change is announced once, by whichever engine sees it first.
 */
export class MemoryHold {
  private reading: MemoryReading | undefined;

  constructor(
    private readonly readAvailableBytes: () => Promise<number>,
    /** `memory_per_cylinder_gb` in bytes; 0 turns the hold off. */
    private readonly minAvailableBytes: number,
  ) {}

  /** The reading that put the hold on, or undefined when there is none. */
  get active(): MemoryReading | undefined {
    return this.reading;
  }

  /**
   * Read the memory to be had now. Returns "held" when this puts the hold on,
   * "released" when it lifts it, and undefined when nothing changed. A reading
   * that cannot be taken changes nothing: measuring is never what stops work.
   */
  async check(): Promise<"held" | "released" | undefined> {
    if (this.minAvailableBytes <= 0) return undefined;
    let availableBytes: number;
    try {
      availableBytes = await this.readAvailableBytes();
    } catch {
      return undefined;
    }
    if (!Number.isFinite(availableBytes) || availableBytes <= 0) return undefined;
    const wasHeld = this.reading !== undefined;
    const low = availableBytes < this.minAvailableBytes;
    this.reading = low ? { availableBytes, minAvailableBytes: this.minAvailableBytes } : undefined;
    if (low && !wasHeld) return "held";
    if (!low && wasHeld) return "released";
    return undefined;
  }
}
