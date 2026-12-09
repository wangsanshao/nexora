import { deepFreeze } from "../../domain/json-value.js";
import {
  assertStepSnapshotLimitsFitStorage,
  type StepSnapshotLimits,
} from "../../domain/step-snapshot.js";

/**
 * Runtime StepSnapshot limits: the single source for AgentClient and the CLI
 * thread commands (ADR-0050). They sit inside the storage schema v1 ceilings
 * (`STORED_STEP_SNAPSHOT_LIMITS`), so no storage change is needed.
 *
 * Every Step's `samplingStep.started` record carries the whole snapshot, and the
 * SQLite projection rejects any single record above 1 MiB
 * (`projection_record_too_large`). `jsonValue.maxTotalBytes` is counted on the
 * exact serialized JSON, so it is the real bound on the snapshot; the other
 * limits are sized so each can be reached on its own without hitting it:
 *
 *   fragments  96 KiB (32 x 32 KiB max)
 * + tools     160 KiB schemas + 128 x ~1 KiB descriptions + entries/hashes
 * + items/env/params/envelope ~ 20 KiB
 * ~ 404 KiB typical worst case, bounded at 512 KiB (JSON escaping slack), which
 * leaves ~512 KiB (~50%) below the 1 MiB record ceiling.
 */
export const RUNTIME_STEP_SNAPSHOT_LIMITS: StepSnapshotLimits = deepFreeze({
  // 8 -> 128: built-in tools plus several MCP servers (each server's own cap is
  // 64 tools). A conversation must not hard-fail because the operator enabled
  // two large servers; overflow above 128 degrades via ToolRegistry skipping.
  maxTools: 128,
  // 64 -> 1024: a window is normally bounded by token compaction, but a long
  // stream of tiny items (many tool call/output pairs) can outgrow a small item
  // cap first. This is now a sanity "last line of defense": the actor compacts
  // on item count (at 0.8x of this value) before the cap is ever reached, and
  // it still sits far below the storage ceiling (32768) and the JSON array cap.
  maxContextItems: 1_024,
  // 8 -> 32 fragments of at most 32 KiB, 96 KiB in total: room for rules,
  // skill metadata and one compaction summary without a Step copying a megabyte.
  maxContextFragments: 32,
  maxFragmentBytes: 32 * 1_024,
  maxTotalFragmentBytes: 96 * 1_024,
  maxParametersBytes: 1_024,
  // 4 KiB -> 16 KiB: the MCP adapter itself accepts input schemas up to 16 KiB.
  maxToolSchemaBytes: 16 * 1_024,
  maxTotalToolSchemaBytes: 160 * 1_024,
  // 100k -> 2M: a sanity cap only; the window policy (ADR-0013) decides.
  maxEstimatedTokens: 2_000_000,
  jsonValue: {
    // Whole-snapshot depth: schema nesting plus the snapshot/tools/spec wrappers.
    maxDepth: 32,
    maxArrayItems: 1_024,
    maxObjectEntries: 1_024,
    maxStringBytes: 32 * 1_024,
    maxNodes: 65_536,
    maxTotalBytes: 512 * 1_024,
  },
});

/**
 * One serialized `samplingStep.started` record must stay at or below this size
 * (the SQLite projection record cap) for every snapshot the limits accept.
 */
export const MAX_DURABLE_RECORD_BYTES = 1_048_576;

assertStepSnapshotLimitsFitStorage(RUNTIME_STEP_SNAPSHOT_LIMITS);
