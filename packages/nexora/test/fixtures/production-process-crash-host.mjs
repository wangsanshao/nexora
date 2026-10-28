import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";
import path from "node:path";

import { createProductionThreadStorage } from "../../dist/adapters/persistence/production-thread-storage.js";
import { ThreadActor } from "../../dist/application/actor/thread-actor.js";
import { DeterministicToolScheduler } from "../../dist/application/tools/deterministic-tool-scheduler.js";
import { ToolRegistry } from "../../dist/application/tools/tool-registry.js";
import { hashCanonicalJson } from "../../dist/domain/canonical-hash.js";
import { hashCanonicalIntent } from "../../dist/domain/canonical-intent.js";
import { commandId, correlationId, modelItemId, samplingStepId, threadId, toolCallId, turnId } from "../../dist/domain/model.js";
import { STORED_STEP_SNAPSHOT_LIMITS } from "../../dist/domain/step-snapshot.js";

const [mode, root, window] = process.argv.slice(2);
const THREAD_ID = threadId("crash-thread");
const TURN_ID = turnId("crash-turn");
const CORRELATION_ID = correlationId("crash-correlation");
const ids = { next: () => randomUUID() };

async function pause(name) {
  if (name !== window) return;
  await new Promise((resolve, reject) => process.send({ type: "window", name, pid: process.pid }, (error) => error ? reject(error) : resolve()));
  await new Promise(() => {});
}

function submission(command) {
  return { commandId: commandId(randomUUID()), causationId: null, correlationId: CORRELATION_ID, command };
}

const registry = new ToolRegistry();
registry.register({
  name: "marker", description: "Test-only durable side effect", revision: "marker:v1",
  input: { schema: { type: "object", properties: {}, additionalProperties: false }, parse: () => ({}) },
  concurrency: "exclusive", sideEffect: "write", backend: { kind: "test", revision: "marker-backend:v1" },
  async execute() {
    const fd = openSync(path.join(root, "marker"), "a", 0o600);
    try { writeSync(fd, "invoked\n"); fsyncSync(fd); } finally { closeSync(fd); }
    await pause("marker");
    return { marker: "committed" };
  },
});
const router = registry.snapshot();
const storage = createProductionThreadStorage({ threadId: THREAD_ID, stateRoot: root, ownerLabel: `crash-host-${process.pid}`, artifactLimits: { minFreeBytes: 0 } });
const delegate = storage.journal;
const journal = {
  readAll: (signal) => delegate.readAll(signal),
  append: (record, signal) => delegate.append(record, signal),
  findByRecordId: (id, signal) => delegate.findByRecordId(id, signal),
  findByCommandId: (id, signal) => delegate.findByCommandId(id, signal),
  close: (signal) => delegate.close(signal),
  async barrier(request, signal) {
    const record = (await delegate.readAll(signal)).find(({ recordSequence }) => recordSequence === request.throughRecordSequence);
    if (record?.payload.type === "artifact.referenced") await pause("artifact-reference-before");
    const ack = await delegate.barrier(request, signal);
    if (record?.payload.type === "toolExecution.started") await pause("started");
    if (record?.payload.type === "modelItem.appended" && record.payload.item.itemType === "tool_output") await pause("checkpoint");
    if (record?.payload.type === "artifact.referenced") await pause("artifact-reference-after");
    return ack;
  },
};
const actor = new ThreadActor({
  threadId: THREAD_ID, journal, mailboxCapacity: 32, completedResultCapacity: 32,
  clock: { now: () => new Date().toISOString() }, recordIds: ids, internalCommandIds: ids,
  stepSnapshotLimits: STORED_STEP_SNAPSHOT_LIMITS, maxPendingSteerItems: 4, maxPendingSteerBytes: 1024, maxSteerItemBytes: 256,
  stepSnapshotMaterialSource: ({ state, stepId }) => ({
    model: { provider: "crash-test", model: "crash-model", capabilities: { toolCalls: true, parallelToolCalls: false, reasoningSummaries: false, providerOpaqueState: false, structuredOutput: false }, opaqueStateCompatibilityKey: null, parameters: {}, outputSchema: null },
    tools: { catalogRevision: router.catalogRevision, visibleSpecsHash: router.visibleSpecsHash, entries: router.entries, visibleSpecs: router.visibleSpecs },
    environment: { cwd: root, workspaceRoots: [root], platform: process.platform, shell: "/bin/sh", gitHead: null },
    context: { windowId: `window-${stepId}`, itemIds: state.modelItems.map(({ id }) => id), fragments: [], estimatedTokens: 0, compactionCheckpointId: null },
    policyRevision: "crash-policy:v1",
  }),
});

try {
  await actor.start();
  if (mode === "recover") {
    const records = await delegate.readAll();
    const references = records.filter(({ payload }) => payload.type === "artifact.referenced").map(({ payload }) => payload.reference);
    const orphans = await storage.artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: references });
    const artifactContents = [];
    for (const reference of references) artifactContents.push(Buffer.from(await storage.artifactStore.read(reference)).toString());
    const state = actor.state();
    const result = {
      type: "recovered", recordCount: records.length, recordHash: hashCanonicalJson(records),
      outputStatuses: state.modelItems.filter(({ type }) => type === "tool_output").map(({ status }) => status),
      executionCount: state.toolExecutions.length, turnStatuses: state.turns.map(({ status }) => status),
      references, artifactContents, orphanBytes: orphans.orphanBytes, orphanCount: orphans.orphanArtifacts.length,
      records,
    };
    await actor.stop();
    process.send(result, () => process.disconnect());
  } else {
    await actor.submit(submission({ type: "thread.create", configRevision: "crash-config:v1" }));
    if (window.startsWith("artifact-")) {
      const reference = await storage.artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("legitimate crash artifact") });
      await pause("artifact-put");
      await actor.submit(submission({ type: "artifact.reference", reference }));
      throw new Error(`Artifact crash window ${window} was not reached`);
    }
    await actor.submit(submission({ type: "turn.queue", turnId: TURN_ID }));
    await actor.submit(submission({ type: "turn.changePhase", turnId: TURN_ID, from: "queued", to: "preparing" }));
    await actor.submit(submission({ type: "turn.changePhase", turnId: TURN_ID, from: "preparing", to: "sampling" }));
    await actor.startTurnTask(TURN_ID, CORRELATION_ID, {
      async run(context) {
        const stepId = samplingStepId("crash-step");
        const snapshot = await context.startSamplingStep(stepId, 1);
        const call = {
          itemId: modelItemId("crash-call-item"), callId: toolCallId("crash-call"), stepId, callIndex: 0, name: "marker",
          argumentsJson: "{}", argumentsHash: hashCanonicalJson({}), providerItemId: "crash-provider-item", providerCallId: "crash-provider-call", providerOutputIndex: 0,
        };
        await context.commandSink.submit(submission({ type: "modelItem.append", item: { itemType: "tool_call", threadId: THREAD_ID, turnId: TURN_ID, ...call } }));
        await context.completeSamplingStep(stepId);
        const scheduler = new DeterministicToolScheduler({
          actor: context.commandSink, router, ids: { commandIds: ids, modelItemIds: ids }, ownResource: context.ownResource,
          policy: { evaluate: ({ intent }) => ({ outcome: "allow", approval: "none", intentHash: hashCanonicalIntent(intent), policyRevision: "crash-policy:v1", permissionProfile: "workspace-write", approvalMode: "never", risk: "write", reasonCode: "test_only" }) },
          sideEffectSafetyGate: { decide: () => ({ outcome: "allow" }) },
          changePhase: (from, to) => context.commandSink.submit(submission({ type: "turn.changePhase", turnId: TURN_ID, from, to })).then(() => undefined),
        });
        return scheduler.executeToolCalls({ threadId: THREAD_ID, turnId: TURN_ID, calls: [call], snapshot, correlationId: CORRELATION_ID, signal: context.signal });
      },
    });
    await actor.waitForTurnTask();
    throw new Error(`Tool crash window ${window} was not reached`);
  }
} catch (error) {
  process.send({ type: "failure", message: error instanceof Error ? error.stack : String(error) }, () => process.exit(1));
}
