import { assertHashMatchesCanonicalJson, assertHashMatchesText } from "./canonical-hash.js";
import { isCredentialFieldName } from "./credential-fields.js";
import type { JsonObject, JsonValue, JsonValueLimits } from "./json-value.js";
import { cloneJsonValue, deepFreeze } from "./json-value.js";
import {
  DomainRecordError,
  modelItemId,
  samplingStepId,
  type IsoTimestamp,
  type ModelItemId,
  type SamplingStepId,
  type ThreadState,
  type TurnId,
} from "./model.js";

export interface ModelCapabilities {
  readonly toolCalls: boolean;
  readonly parallelToolCalls: boolean;
  readonly reasoningSummaries: boolean;
  readonly providerOpaqueState: boolean;
  readonly structuredOutput: boolean;
  /** Absent only in legacy stored snapshots; absence disables image input. */
  readonly imageInput?: boolean;
}

export interface ResolvedToolRef {
  readonly name: string;
  readonly revision: string;
}

export interface CapturedToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
}

export interface CapturedContextFragment {
  readonly key: string;
  readonly role: "developer" | "system" | "user";
  readonly priority: number;
  readonly content: string;
  readonly contentHash: string;
}

/**
 * Canonical fragment order (ADR-0050): priority ascending, equal priorities by
 * key in UTF-16 code-unit order. Keys are unique, so the order is total and
 * independent of the input order. Runs at capture time only; stored snapshots
 * are never re-sorted, so replay and the request prefix stay byte-identical.
 */
export function orderContextFragments<T extends Pick<CapturedContextFragment, "key" | "priority">>(
  fragments: readonly T[],
): T[] {
  return [...fragments].sort((left, right) =>
    left.priority - right.priority || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

export interface StepSnapshot {
  readonly id: SamplingStepId;
  readonly capturedAt: IsoTimestamp;
  readonly model: {
    readonly provider: string;
    readonly model: string;
    readonly capabilities: ModelCapabilities;
    readonly opaqueStateCompatibilityKey: string | null;
    readonly parameters: JsonObject;
    readonly outputSchema: JsonObject | null;
  };
  readonly tools: {
    readonly catalogRevision: string;
    readonly visibleSpecsHash: string;
    readonly entries: readonly ResolvedToolRef[];
    readonly visibleSpecs: readonly CapturedToolSpec[];
  };
  readonly environment: {
    readonly cwd: string;
    readonly workspaceRoots: readonly string[];
    readonly platform: NodeJS.Platform;
    readonly shell: string;
    readonly gitHead: string | null;
  };
  readonly context: {
    readonly windowId: string;
    readonly itemIds: readonly ModelItemId[];
    readonly consumedSteerItemIds: readonly ModelItemId[];
    readonly fragments: readonly CapturedContextFragment[];
    readonly estimatedTokens: number;
    readonly compactionCheckpointId: string | null;
  };
  readonly configRevision: string;
  readonly policyRevision: string;
}

declare const validatedStepSnapshotBrand: unique symbol;

export type ValidatedStepSnapshot = StepSnapshot & {
  readonly [validatedStepSnapshotBrand]: true;
};

export interface StepSnapshotLimits {
  readonly maxTools: number;
  readonly maxContextItems: number;
  readonly maxContextFragments: number;
  readonly maxFragmentBytes: number;
  readonly maxTotalFragmentBytes: number;
  readonly maxParametersBytes: number;
  readonly maxToolSchemaBytes: number;
  readonly maxTotalToolSchemaBytes: number;
  readonly maxEstimatedTokens: number;
  readonly jsonValue: JsonValueLimits;
}

// Storage schema v1 hard caps; changing them requires a new storage schema version.
export const STORED_STEP_SNAPSHOT_LIMITS = deepFreeze({
  maxTools: 256,
  maxContextItems: 32_768,
  maxContextFragments: 1_024,
  maxFragmentBytes: 256 * 1_024,
  maxTotalFragmentBytes: 8 * 1_024 * 1_024,
  maxParametersBytes: 1 * 1_024 * 1_024,
  maxToolSchemaBytes: 1 * 1_024 * 1_024,
  maxTotalToolSchemaBytes: 16 * 1_024 * 1_024,
  maxEstimatedTokens: 8_000_000,
  jsonValue: {
    maxDepth: 64,
    maxArrayItems: 65_536,
    maxObjectEntries: 65_536,
    maxStringBytes: 1 * 1_024 * 1_024,
    maxNodes: 1_000_000,
    maxTotalBytes: 32 * 1_024 * 1_024,
  },
} as const satisfies StepSnapshotLimits);

const textEncoder = new TextEncoder();
const validatedSnapshots = new WeakSet<object>();
const platformValues = new Set<NodeJS.Platform>([
  "aix",
  "android",
  "cygwin",
  "darwin",
  "freebsd",
  "haiku",
  "linux",
  "netbsd",
  "openbsd",
  "sunos",
  "win32",
]);

export function parseStepSnapshot(
  input: unknown,
  limits: StepSnapshotLimits,
): ValidatedStepSnapshot {
  assertSnapshotLimits(limits);
  const root = asObject(cloneJsonValue(input, limits.jsonValue), "StepSnapshot");
  assertExactKeys(
    root,
    ["id", "capturedAt", "model", "tools", "environment", "context", "configRevision", "policyRevision"],
    "StepSnapshot",
  );

  const model = parseModel(root.model);
  assertNoCredentialKeys(model.parameters, "model.parameters");
  if (model.outputSchema) {
    assertNoCredentialKeys(model.outputSchema, "model.outputSchema", true);
  }
  assertSerializedBytes(model.parameters, limits.maxParametersBytes, "model parameters");
  const tools = parseTools(root.tools, limits);
  if (!model.capabilities.toolCalls && tools.entries.length > 0) {
    throw new TypeError("StepSnapshot cannot expose tools when model tool calls are disabled");
  }
  const environment = parseEnvironment(root.environment);
  const context = parseContext(root.context, limits);
  const snapshot: StepSnapshot = {
    id: samplingStepId(asNonEmptyString(root.id, "StepSnapshot.id")),
    capturedAt: parseTimestamp(root.capturedAt),
    model,
    tools,
    environment,
    context,
    configRevision: asNonEmptyString(root.configRevision, "StepSnapshot.configRevision"),
    policyRevision: asNonEmptyString(root.policyRevision, "StepSnapshot.policyRevision"),
  };
  const validated = deepFreeze(snapshot) as ValidatedStepSnapshot;
  validatedSnapshots.add(validated);
  return validated;
}

export function parseStoredStepSnapshot(input: unknown): ValidatedStepSnapshot {
  return parseStepSnapshot(input, STORED_STEP_SNAPSHOT_LIMITS);
}

export function assertStepSnapshotLimitsFitStorage(limits: StepSnapshotLimits): void {
  assertSnapshotLimits(limits);
  for (const name of [
    "maxTools",
    "maxContextItems",
    "maxContextFragments",
    "maxFragmentBytes",
    "maxTotalFragmentBytes",
    "maxParametersBytes",
    "maxToolSchemaBytes",
    "maxTotalToolSchemaBytes",
    "maxEstimatedTokens",
  ] as const) {
    if (limits[name] > STORED_STEP_SNAPSHOT_LIMITS[name]) {
      throw new RangeError(`${name} exceeds the storage schema v1 limit`);
    }
  }
  for (const name of [
    "maxDepth",
    "maxArrayItems",
    "maxObjectEntries",
    "maxStringBytes",
    "maxNodes",
    "maxTotalBytes",
  ] as const) {
    if (limits.jsonValue[name] > STORED_STEP_SNAPSHOT_LIMITS.jsonValue[name]) {
      throw new RangeError(`jsonValue.${name} exceeds the storage schema v1 limit`);
    }
  }
  if (
    limits.maxTools > limits.jsonValue.maxArrayItems ||
    limits.maxContextItems > limits.jsonValue.maxArrayItems ||
    limits.maxContextFragments > limits.jsonValue.maxArrayItems
  ) {
    throw new RangeError("Snapshot collection limits must fit the JSON array item limit");
  }
  if (limits.maxFragmentBytes > limits.jsonValue.maxStringBytes) {
    throw new RangeError("maxFragmentBytes must fit the JSON string byte limit");
  }
  for (const name of [
    "maxTotalFragmentBytes",
    "maxParametersBytes",
    "maxToolSchemaBytes",
    "maxTotalToolSchemaBytes",
  ] as const) {
    if (limits[name] > limits.jsonValue.maxTotalBytes) {
      throw new RangeError(`${name} must fit the JSON total byte limit`);
    }
  }
}

export function isValidatedStepSnapshot(value: unknown): value is ValidatedStepSnapshot {
  return typeof value === "object" && value !== null && validatedSnapshots.has(value);
}

export function assertStepSnapshotMatchesThreadState(
  snapshot: StepSnapshot,
  state: ThreadState,
  targetTurnId: TurnId,
  startedRecordSequence?: number,
): void {
  const contextIds = snapshot.context.itemIds;
  if (new Set(contextIds).size !== contextIds.length) {
    throw new DomainRecordError("StepSnapshot context item IDs must be unique");
  }

  const modelItemIndexes = new Map<ModelItemId, number>();
  for (const [index, item] of state.modelItems.entries()) {
    if (modelItemIndexes.has(item.id)) {
      throw new DomainRecordError(`ThreadState contains duplicate ModelItem ID: ${item.id}`);
    }
    modelItemIndexes.set(item.id, index);
  }

  const checkpointProblem = describeStepSnapshotCheckpointProblem(snapshot, state, startedRecordSequence);
  if (checkpointProblem) {
    throw new DomainRecordError(checkpointProblem);
  }

  let previousIndex = -1;
  for (const id of contextIds) {
    const index = modelItemIndexes.get(id);
    if (index === undefined) {
      throw new DomainRecordError(`StepSnapshot context references unknown ModelItem ID: ${id}`);
    }
    if (index <= previousIndex) {
      throw new DomainRecordError(
        "StepSnapshot context item IDs must preserve ThreadState ModelItem order",
      );
    }
    previousIndex = index;
  }

  const consumedIds = snapshot.context.consumedSteerItemIds;
  if (new Set(consumedIds).size !== consumedIds.length) {
    throw new DomainRecordError("StepSnapshot consumed steer item IDs must be unique");
  }
  const contextIdSet = new Set(contextIds);
  if (consumedIds.some((id) => !contextIdSet.has(id))) {
    throw new DomainRecordError(
      "StepSnapshot consumed steer item IDs must be included in context item IDs",
    );
  }

  for (const pendingSteer of state.pendingSteers) {
    if (pendingSteer.turnId !== targetTurnId) {
      throw new DomainRecordError("Pending steer input must belong to the target Turn");
    }
  }
  const pendingIds = state.pendingSteers.map(({ itemId }) => itemId);
  if (
    consumedIds.length !== pendingIds.length ||
    consumedIds.some((id, index) => id !== pendingIds[index])
  ) {
    throw new DomainRecordError(
      "StepSnapshot must consume all pending steer input in FIFO order",
    );
  }
}

/**
 * A snapshot may only reference a checkpoint recorded before it, and the
 * context window must be exactly its retained window plus later input preceding the step.
 */
export function describeStepSnapshotCheckpointProblem(
  snapshot: Pick<StepSnapshot, "context">,
  state: Pick<ThreadState, "checkpoints" | "modelItems">,
  startedRecordSequence?: number,
): string | null {
  const checkpointId = snapshot.context.compactionCheckpointId;
  if (checkpointId === null) {
    return null;
  }
  const checkpoint = state.checkpoints.find((candidate) => candidate.checkpointId === checkpointId);
  if (!checkpoint) {
    return `StepSnapshot references unknown compaction checkpoint: ${checkpointId}`;
  }
  const retainedIds = new Set(checkpoint.retainedItemIds);
  const retained = state.modelItems.filter((item) =>
    (startedRecordSequence === undefined || item.appendedRecordSequence < startedRecordSequence)
    && (retainedIds.has(item.id) || item.appendedRecordSequence > checkpoint.sourceRecordSequence),
  ).map((item) => item.id);
  const contextIds = snapshot.context.itemIds;
  if (retained.length !== contextIds.length || retained.some((id, index) => id !== contextIds[index])) {
    return "StepSnapshot context must match its compaction checkpoint retained items";
  }
  if (checkpoint.summary) {
    const key = `compaction_summary:${checkpointId}`;
    const fragment = snapshot.context.fragments.find((candidate) => candidate.key === key);
    if (!fragment || fragment.role !== "system" || fragment.contentHash !== checkpoint.summary.sha256) {
      return "StepSnapshot must carry the compaction summary fragment";
    }
  }
  if (startedRecordSequence !== undefined && checkpoint.sourceRecordSequence >= startedRecordSequence) {
    return "StepSnapshot must reference a compaction checkpoint recorded before the step";
  }
  return null;
}

function parseModel(value: JsonValue | undefined): StepSnapshot["model"] {
  const object = asObject(value, "StepSnapshot.model");
  assertExactKeys(
    object,
    ["provider", "model", "capabilities", "opaqueStateCompatibilityKey", "parameters", "outputSchema"],
    "StepSnapshot.model",
  );
  const capabilities = asObject(object.capabilities, "StepSnapshot.model.capabilities");
  assertExactKeys(
    capabilities,
    ["toolCalls", "parallelToolCalls", "reasoningSummaries", "providerOpaqueState", "structuredOutput",
      ...("imageInput" in capabilities ? ["imageInput"] : [])],
    "StepSnapshot.model.capabilities",
  );
  const parsedCapabilities: ModelCapabilities = {
    toolCalls: asBoolean(capabilities.toolCalls, "capabilities.toolCalls"),
    parallelToolCalls: asBoolean(
      capabilities.parallelToolCalls,
      "capabilities.parallelToolCalls",
    ),
    reasoningSummaries: asBoolean(
      capabilities.reasoningSummaries,
      "capabilities.reasoningSummaries",
    ),
    providerOpaqueState: asBoolean(
      capabilities.providerOpaqueState,
      "capabilities.providerOpaqueState",
    ),
    structuredOutput: asBoolean(
      capabilities.structuredOutput,
      "capabilities.structuredOutput",
    ),
  };
  if ("imageInput" in capabilities) {
    Object.assign(parsedCapabilities, { imageInput: asBoolean(capabilities.imageInput, "capabilities.imageInput") });
  }
  const opaqueStateCompatibilityKey = asNullableNonEmptyString(
    object.opaqueStateCompatibilityKey,
    "StepSnapshot.model.opaqueStateCompatibilityKey",
  );
  const outputSchema =
    object.outputSchema === null
      ? null
      : asObject(object.outputSchema, "StepSnapshot.model.outputSchema");
  if (parsedCapabilities.parallelToolCalls && !parsedCapabilities.toolCalls) {
    throw new TypeError("parallel tool calls require tool call capability");
  }
  if (parsedCapabilities.providerOpaqueState !== (opaqueStateCompatibilityKey !== null)) {
    throw new TypeError(
      "provider opaque state capability and compatibility key must be enabled together",
    );
  }
  if (outputSchema !== null && !parsedCapabilities.structuredOutput) {
    throw new TypeError("model output schema requires structured output capability");
  }
  return {
    provider: asNonEmptyString(object.provider, "StepSnapshot.model.provider"),
    model: asNonEmptyString(object.model, "StepSnapshot.model.model"),
    capabilities: parsedCapabilities,
    opaqueStateCompatibilityKey,
    parameters: asObject(object.parameters, "StepSnapshot.model.parameters"),
    outputSchema,
  };
}

function parseTools(value: JsonValue | undefined, limits: StepSnapshotLimits): StepSnapshot["tools"] {
  const object = asObject(value, "StepSnapshot.tools");
  assertExactKeys(
    object,
    ["catalogRevision", "visibleSpecsHash", "entries", "visibleSpecs"],
    "StepSnapshot.tools",
  );
  const rawEntries = asArray(object.entries, "StepSnapshot.tools.entries");
  const rawSpecs = asArray(object.visibleSpecs, "StepSnapshot.tools.visibleSpecs");
  assertArrayLimit(rawEntries, limits.maxTools, "tool entries");
  assertArrayLimit(rawSpecs, limits.maxTools, "visible tool specs");
  if (rawEntries.length !== rawSpecs.length) {
    throw new TypeError("tool entries and visible specs must have the same length");
  }

  const names = new Set<string>();
  const entries = rawEntries.map((entry, index) => {
    const item = asObject(entry, `tool entry ${index}`);
    assertExactKeys(item, ["name", "revision"], `tool entry ${index}`);
    const name = asNonEmptyString(item.name, `tool entry ${index} name`);
    if (names.has(name)) {
      throw new TypeError(`duplicate tool entry name: ${name}`);
    }
    names.add(name);
    return { name, revision: asNonEmptyString(item.revision, `tool entry ${index} revision`) };
  });

  let totalSchemaBytes = 0;
  const visibleSpecs = rawSpecs.map((spec, index) => {
    const item = asObject(spec, `visible tool spec ${index}`);
    assertExactKeys(item, ["name", "description", "inputSchema"], `visible tool spec ${index}`);
    const name = asNonEmptyString(item.name, `visible tool spec ${index} name`);
    if (name !== entries[index]?.name) {
      throw new TypeError("tool entries and visible specs must use the same order and names");
    }
    const inputSchema = asObject(item.inputSchema, `visible tool spec ${name} schema`);
    assertNoCredentialKeys(inputSchema, `visible tool spec ${name} schema`, true);
    const schemaBytes = serializedBytes(inputSchema);
    if (schemaBytes > limits.maxToolSchemaBytes) {
      throw new RangeError(`visible tool spec ${name} exceeds schema byte limit`);
    }
    totalSchemaBytes += schemaBytes;
    return {
      name,
      description: asString(item.description, `visible tool spec ${name} description`),
      inputSchema,
    };
  });
  if (totalSchemaBytes > limits.maxTotalToolSchemaBytes) {
    throw new RangeError("visible tool specs exceed total schema byte limit");
  }

  const visibleSpecsHash = asNonEmptyString(object.visibleSpecsHash, "tool visibleSpecsHash");
  assertHashMatchesCanonicalJson(
    visibleSpecsHash,
    visibleSpecs,
    "StepSnapshot.tools.visibleSpecsHash",
  );

  return {
    catalogRevision: asNonEmptyString(object.catalogRevision, "tool catalogRevision"),
    visibleSpecsHash,
    entries,
    visibleSpecs,
  };
}

function parseEnvironment(value: JsonValue | undefined): StepSnapshot["environment"] {
  const object = asObject(value, "StepSnapshot.environment");
  assertExactKeys(
    object,
    ["cwd", "workspaceRoots", "platform", "shell", "gitHead"],
    "StepSnapshot.environment",
  );
  const platform = asNonEmptyString(object.platform, "environment.platform") as NodeJS.Platform;
  if (!platformValues.has(platform)) {
    throw new TypeError(`Unsupported environment platform: ${platform}`);
  }
  return {
    cwd: asNonEmptyString(object.cwd, "environment.cwd"),
    workspaceRoots: asArray(object.workspaceRoots, "environment.workspaceRoots").map(
      (root, index) => asNonEmptyString(root, `workspace root ${index}`),
    ),
    platform,
    shell: asNonEmptyString(object.shell, "environment.shell"),
    gitHead: asNullableString(object.gitHead, "environment.gitHead"),
  };
}

function parseContext(value: JsonValue | undefined, limits: StepSnapshotLimits): StepSnapshot["context"] {
  const object = asObject(value, "StepSnapshot.context");
  assertExactKeys(
    object,
    ["windowId", "itemIds", "consumedSteerItemIds", "fragments", "estimatedTokens", "compactionCheckpointId"],
    "StepSnapshot.context",
  );
  const itemIds = asArray(object.itemIds, "context.itemIds").map((id, index) =>
    modelItemId(asNonEmptyString(id, `context item ID ${index}`)),
  );
  const consumedSteerItemIds = asArray(
    object.consumedSteerItemIds,
    "context.consumedSteerItemIds",
  ).map((id, index) =>
    modelItemId(asNonEmptyString(id, `consumed steer item ID ${index}`)),
  );
  assertArrayLimit(itemIds, limits.maxContextItems, "context item IDs");
  assertArrayLimit(consumedSteerItemIds, limits.maxContextItems, "consumed steer item IDs");
  assertUnique(itemIds, "context item ID");
  assertUnique(consumedSteerItemIds, "consumed steer item ID");
  const itemIdSet = new Set(itemIds);
  if (consumedSteerItemIds.some((id) => !itemIdSet.has(id))) {
    throw new TypeError("consumed steer item IDs must be included in context item IDs");
  }

  const rawFragments = asArray(object.fragments, "context.fragments");
  assertArrayLimit(rawFragments, limits.maxContextFragments, "context fragments");
  const fragmentKeys = new Set<string>();
  let totalFragmentBytes = 0;
  const fragments = rawFragments.map((fragment, index) => {
    const item = asObject(fragment, `context fragment ${index}`);
    assertExactKeys(
      item,
      ["key", "role", "priority", "content", "contentHash"],
      `context fragment ${index}`,
    );
    const key = asNonEmptyString(item.key, `context fragment ${index} key`);
    if (fragmentKeys.has(key)) {
      throw new TypeError(`duplicate context fragment key: ${key}`);
    }
    fragmentKeys.add(key);
    const rawRole = asNonEmptyString(item.role, `context fragment ${key} role`);
    if (rawRole !== "developer" && rawRole !== "system" && rawRole !== "user") {
      throw new TypeError(`Unsupported context fragment role: ${rawRole}`);
    }
    const role: CapturedContextFragment["role"] = rawRole;
    const content = asString(item.content, `context fragment ${key} content`);
    const contentBytes = textEncoder.encode(content).byteLength;
    if (contentBytes > limits.maxFragmentBytes) {
      throw new RangeError(`context fragment ${key} exceeds byte limit`);
    }
    totalFragmentBytes += contentBytes;
    const contentHash = asNonEmptyString(item.contentHash, `context fragment ${key} contentHash`);
    assertHashMatchesText(contentHash, content, `StepSnapshot.context.fragments.${key}.contentHash`);
    return {
      key,
      role,
      priority: asSafeInteger(item.priority, `context fragment ${key} priority`),
      content,
      contentHash,
    };
  });
  if (totalFragmentBytes > limits.maxTotalFragmentBytes) {
    throw new RangeError("context fragments exceed total byte limit");
  }

  const estimatedTokens = asNonNegativeSafeInteger(
    object.estimatedTokens,
    "estimatedTokens",
  );
  if (estimatedTokens > limits.maxEstimatedTokens) {
    throw new RangeError(`estimatedTokens exceeds limit ${limits.maxEstimatedTokens}`);
  }
  return {
    windowId: asNonEmptyString(object.windowId, "context.windowId"),
    itemIds,
    consumedSteerItemIds,
    fragments,
    estimatedTokens,
    compactionCheckpointId: asNullableString(
      object.compactionCheckpointId,
      "context.compactionCheckpointId",
    ),
  };
}

function assertNoCredentialKeys(value: JsonValue, path: string, jsonSchema = false): void {
  if (Array.isArray(value)) {
    value.forEach((child, index) =>
      assertNoCredentialKeys(child, `${path}[${index}]`, jsonSchema),
    );
    return;
  }
  if (!isJsonObject(value)) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (jsonSchema && key === "required") {
      assertNoCredentialPropertyNameList(child, `${path}.required`);
    }
    if (jsonSchema && key === "dependentRequired" && isJsonObject(child)) {
      for (const [propertyName, dependencies] of Object.entries(child)) {
        assertAllowedSchemaPropertyName(propertyName, `${path}.dependentRequired.${propertyName}`);
        assertNoCredentialPropertyNameList(
          dependencies,
          `${path}.dependentRequired.${propertyName}`,
        );
      }
    }
    const normalizedKey = normalizeFieldName(key);
    if (isCredentialFieldName(normalizedKey)) {
      throw new TypeError(`${path} contains forbidden credential field ${key}`);
    }
    if (jsonSchema && (key === "properties" || key === "$defs") && isJsonObject(child)) {
      for (const [propertyName, propertySchema] of Object.entries(child)) {
        const propertyPath = `${path}.${key}.${propertyName}`;
        assertAllowedSchemaPropertyName(propertyName, propertyPath);
        assertNoCredentialKeys(propertySchema, propertyPath, true);
      }
      continue;
    }
    assertNoCredentialKeys(child, `${path}.${key}`, jsonSchema);
  }
}

function assertNoCredentialPropertyNameList(value: JsonValue, path: string): void {
  if (!Array.isArray(value)) {
    return;
  }
  for (const [index, propertyName] of value.entries()) {
    if (typeof propertyName !== "string") {
      continue;
    }
    assertAllowedSchemaPropertyName(propertyName, `${path}[${index}]`);
  }
}

function assertAllowedSchemaPropertyName(propertyName: string, path: string): void {
  if (isCredentialFieldName(normalizeFieldName(propertyName))) {
    throw new TypeError(`${path} declares a forbidden credential property`);
  }
}

function normalizeFieldName(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9]/g, "").toLowerCase();
}

function assertSnapshotLimits(limits: StepSnapshotLimits): void {
  for (const [value, name] of [
    [limits.maxTools, "maxTools"],
    [limits.maxContextItems, "maxContextItems"],
    [limits.maxContextFragments, "maxContextFragments"],
    [limits.maxFragmentBytes, "maxFragmentBytes"],
    [limits.maxTotalFragmentBytes, "maxTotalFragmentBytes"],
    [limits.maxParametersBytes, "maxParametersBytes"],
    [limits.maxToolSchemaBytes, "maxToolSchemaBytes"],
    [limits.maxTotalToolSchemaBytes, "maxTotalToolSchemaBytes"],
    [limits.maxEstimatedTokens, "maxEstimatedTokens"],
    [limits.jsonValue.maxDepth, "jsonValue.maxDepth"],
    [limits.jsonValue.maxArrayItems, "jsonValue.maxArrayItems"],
    [limits.jsonValue.maxObjectEntries, "jsonValue.maxObjectEntries"],
    [limits.jsonValue.maxStringBytes, "jsonValue.maxStringBytes"],
    [limits.jsonValue.maxNodes, "jsonValue.maxNodes"],
    [limits.jsonValue.maxTotalBytes, "jsonValue.maxTotalBytes"],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`${name} must be a positive safe integer`);
    }
  }
}

function asObject(value: JsonValue | undefined, path: string): JsonObject {
  if (!isJsonObject(value)) {
    throw new TypeError(`${path} must be a JSON object`);
  }
  return value;
}

function asArray(value: JsonValue | undefined, path: string): readonly JsonValue[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${path} must be a JSON array`);
  }
  return value;
}

function asString(value: JsonValue | undefined, path: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${path} must be a string`);
  }
  return value;
}

function asNonEmptyString(value: JsonValue | undefined, path: string): string {
  const string = asString(value, path);
  if (string.length === 0) {
    throw new TypeError(`${path} must not be empty`);
  }
  return string;
}

function asNullableString(value: JsonValue | undefined, path: string): string | null {
  return value === null ? null : asString(value, path);
}

function asNullableNonEmptyString(value: JsonValue | undefined, path: string): string | null {
  return value === null ? null : asNonEmptyString(value, path);
}

function asBoolean(value: JsonValue | undefined, path: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${path} must be a boolean`);
  }
  return value;
}

function asSafeInteger(value: JsonValue | undefined, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new TypeError(`${path} must be a safe integer`);
  }
  return value;
}

function asNonNegativeSafeInteger(value: JsonValue | undefined, path: string): number {
  const number = asSafeInteger(value, path);
  if (number < 0) {
    throw new RangeError(`${path} must be non-negative`);
  }
  return number;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertExactKeys(value: JsonObject, expected: readonly string[], path: string): void {
  const expectedKeys = new Set(expected);
  for (const key of Object.keys(value)) {
    if (!expectedKeys.has(key)) {
      throw new TypeError(`${path} contains unknown field ${key}`);
    }
  }
  for (const key of expected) {
    if (!(key in value)) {
      throw new TypeError(`${path} is missing field ${key}`);
    }
  }
}

function assertArrayLimit(value: readonly unknown[], limit: number, name: string): void {
  if (value.length > limit) {
    throw new RangeError(`${name} exceeds limit ${limit}`);
  }
}

function assertUnique(values: readonly string[], name: string): void {
  if (new Set(values).size !== values.length) {
    throw new TypeError(`duplicate ${name}`);
  }
}

function parseTimestamp(value: JsonValue | undefined): IsoTimestamp {
  const timestamp = asString(value, "capturedAt");
  const parsed = new Date(timestamp);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== timestamp) {
    throw new TypeError("capturedAt must be a canonical ISO timestamp");
  }
  return timestamp;
}

function assertSerializedBytes(value: JsonObject, limit: number, name: string): void {
  if (serializedBytes(value) > limit) {
    throw new RangeError(`${name} exceeds byte limit ${limit}`);
  }
}

function serializedBytes(value: JsonObject): number {
  return textEncoder.encode(JSON.stringify(value)).byteLength;
}
