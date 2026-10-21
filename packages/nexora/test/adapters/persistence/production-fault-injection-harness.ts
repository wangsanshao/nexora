import { renameSync } from "node:fs";
import path from "node:path";

import type { DurabilitySyncHooks } from "../../../src/adapters/persistence/durability-sync.js";

export type FaultOperation = "rename" | "syncDirectory" | "syncFile";
export type FaultTiming = "after" | "before";

export interface FaultPoint {
  readonly operation: FaultOperation;
  readonly timing: FaultTiming;
  readonly match?: string;
  readonly occurrence?: number;
}

export interface ProductionFaultHarness {
  readonly events: readonly string[];
  readonly hooks: DurabilitySyncHooks;
}

export function createProductionFaultHarness(fault: FaultPoint | null): ProductionFaultHarness {
  const events: string[] = [];
  const counts = new Map<string, number>();
  const shouldFault = (operation: FaultOperation, target: string) => {
    if (!fault || fault.operation !== operation) return false;
    if (fault.match && !target.includes(fault.match)) return false;
    const key = `${operation}:${fault.match ?? "*"}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count === (fault.occurrence ?? 1);
  };
  const fail = (operation: FaultOperation) => {
    throw new Error(`fault:${operation}`);
  };
  return {
    get events() {
      return events;
    },
    hooks: {
      rename(from, to) {
        const event = `rename:${path.basename(from)}:${path.basename(to)}`;
        events.push(event);
        const target = `${from}:${to}`;
        if (fault?.timing === "before" && shouldFault("rename", target)) fail("rename");
        renameSync(from, to);
        if (fault?.timing === "after" && shouldFault("rename", target)) fail("rename");
      },
      syncDirectory(directoryPath) {
        events.push(`syncDirectory:${path.basename(directoryPath)}`);
        if (shouldFault("syncDirectory", directoryPath)) fail("syncDirectory");
      },
      syncFile(filePath) {
        events.push(`syncFile:${path.basename(filePath)}`);
        if (shouldFault("syncFile", filePath)) fail("syncFile");
      },
    },
  };
}
