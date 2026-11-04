import { imageInputLimits } from "../../domain/image-input.js";

import { appServerLimits } from "./experimental.js";

export type Validation<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

export interface InitializeParams {
  readonly protocolRevision?: number;
  readonly clientName?: string;
}

export interface ThreadParams {
  readonly threadId: string;
}

export interface CreateThreadParams {
  readonly threadId?: string;
}

export interface ThreadListParams {
  readonly limit?: number;
}

export interface TurnStartParams {
  readonly prompt: string;
  /** Inline image bytes; an empty prompt is only accepted with images. */
  readonly images: readonly Uint8Array[];
}

export interface ApprovalRespondParams {
  readonly approvalId: string;
  readonly decision: "approved" | "denied";
}

const threadIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const maxClientNameChars = 64;

export function validateEmptyParams(value: unknown): Validation<Record<string, never>> {
  if (value === undefined || value === null) return { ok: true, value: {} };
  if (!isPlainObject(value)) return { ok: false, error: "params must be an object" };
  const unknown = rejectUnknown(value, []);
  if (unknown) return { ok: false, error: unknown };
  return { ok: true, value: {} };
}

export function validateInitializeParams(value: unknown): Validation<InitializeParams> {
  if (value === undefined || value === null) return { ok: true, value: {} };
  if (!isPlainObject(value)) return { ok: false, error: "params must be an object" };
  const unknown = rejectUnknown(value, ["protocolRevision", "clientName"]);
  if (unknown) return { ok: false, error: unknown };

  const revision = value["protocolRevision"];
  if (revision !== undefined && (!Number.isSafeInteger(revision) || (revision as number) <= 0)) {
    return { ok: false, error: "protocolRevision must be a positive integer" };
  }
  const clientName = value["clientName"];
  if (clientName !== undefined) {
    if (typeof clientName !== "string") return { ok: false, error: "clientName must be a string" };
    if (clientName.length > maxClientNameChars) return { ok: false, error: "clientName is too long" };
  }
  return {
    ok: true,
    value: {
      ...(revision === undefined ? {} : { protocolRevision: revision as number }),
      ...(clientName === undefined ? {} : { clientName: clientName as string }),
    },
  };
}

export function validateThreadParams(value: unknown): Validation<ThreadParams> {
  if (!isPlainObject(value)) return { ok: false, error: "params must be an object" };
  const unknown = rejectUnknown(value, ["threadId"]);
  if (unknown) return { ok: false, error: unknown };
  const threadIdValue = value["threadId"];
  if (typeof threadIdValue !== "string" || !threadIdPattern.test(threadIdValue)) {
    return { ok: false, error: "threadId must match ^[A-Za-z0-9._:-]{1,128}$" };
  }
  return { ok: true, value: { threadId: threadIdValue } };
}

export function validateCreateThreadParams(value: unknown): Validation<CreateThreadParams> {
  if (value === undefined || value === null) return { ok: true, value: {} };
  if (!isPlainObject(value)) return { ok: false, error: "params must be an object" };
  const unknown = rejectUnknown(value, ["threadId"]);
  if (unknown) return { ok: false, error: unknown };
  const threadIdValue = value["threadId"];
  if (threadIdValue === undefined) return { ok: true, value: {} };
  if (typeof threadIdValue !== "string" || !threadIdPattern.test(threadIdValue)) {
    return { ok: false, error: "threadId must match ^[A-Za-z0-9._:-]{1,128}$" };
  }
  return { ok: true, value: { threadId: threadIdValue } };
}

export function validateThreadListParams(value: unknown): Validation<ThreadListParams> {
  if (value === undefined || value === null) return { ok: true, value: {} };
  if (!isPlainObject(value)) return { ok: false, error: "params must be an object" };
  const unknown = rejectUnknown(value, ["limit"]);
  if (unknown) return { ok: false, error: unknown };
  const limit = value["limit"];
  if (limit === undefined) return { ok: true, value: {} };
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > appServerLimits.maxThreadListLimit) {
    return { ok: false, error: `limit must be an integer between 1 and ${appServerLimits.maxThreadListLimit}` };
  }
  return { ok: true, value: { limit: limit as number } };
}

export function validateTurnStartParams(value: unknown): Validation<TurnStartParams> {
  if (!isPlainObject(value)) return { ok: false, error: "params must be an object" };
  const unknown = rejectUnknown(value, ["prompt", "images"]);
  if (unknown) return { ok: false, error: unknown };
  const prompt = value["prompt"];
  if (typeof prompt !== "string") return { ok: false, error: "prompt must be a string" };
  const trimmed = prompt.trim();
  if (Buffer.byteLength(trimmed, "utf8") > appServerLimits.maxPromptBytes) {
    return { ok: false, error: `prompt exceeds ${appServerLimits.maxPromptBytes} bytes` };
  }
  const images = validateTurnStartImages(value["images"]);
  if (!images.ok) return images;
  if (trimmed.length === 0 && images.value.length === 0) {
    return { ok: false, error: "prompt must not be empty without images" };
  }
  return { ok: true, value: { prompt: trimmed, images: images.value } };
}

/** Strict canonical base64; each entry owns at most one image's bytes. */
const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function validateTurnStartImages(value: unknown): Validation<readonly Uint8Array[]> {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value)) return { ok: false, error: "images must be an array" };
  if (value.length === 0) return { ok: false, error: "images must not be empty" };
  if (value.length > imageInputLimits.maxImages) {
    return { ok: false, error: `images accepts at most ${imageInputLimits.maxImages} entries` };
  }
  const decoded: Uint8Array[] = [];
  let totalBytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const entry: unknown = value[index];
    if (!isPlainObject(entry)) return { ok: false, error: `images[${index}] must be an object` };
    const fields = rejectUnknown(entry, ["dataBase64"]);
    if (fields) return { ok: false, error: `images[${index}]: ${fields}` };
    const data = entry["dataBase64"];
    if (typeof data !== "string" || data.length === 0) {
      return { ok: false, error: `images[${index}].dataBase64 must be a non-empty string` };
    }
    if (data.length % 4 !== 0 || data.length > 4 * Math.ceil(imageInputLimits.maxImageBytes / 3) + 4
      || !base64Pattern.test(data)) {
      return { ok: false, error: `images[${index}].dataBase64 must be canonical base64` };
    }
    const bytes = Buffer.from(data, "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > imageInputLimits.maxImageBytes) {
      return { ok: false, error: `images[${index}] exceeds ${imageInputLimits.maxImageBytes} bytes` };
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > imageInputLimits.maxTotalImageBytes) {
      return { ok: false, error: `images exceed ${imageInputLimits.maxTotalImageBytes} total bytes` };
    }
    decoded.push(new Uint8Array(bytes));
  }
  return { ok: true, value: decoded };
}

export function validateApprovalRespondParams(value: unknown): Validation<ApprovalRespondParams> {
  if (!isPlainObject(value)) return { ok: false, error: "params must be an object" };
  const unknown = rejectUnknown(value, ["approvalId", "decision"]);
  if (unknown) return { ok: false, error: unknown };
  const approvalId = value["approvalId"];
  if (
    typeof approvalId !== "string" ||
    approvalId.length === 0 ||
    approvalId.length > appServerLimits.maxApprovalIdChars ||
    !threadIdPattern.test(approvalId)
  ) {
    return { ok: false, error: "approvalId must match ^[A-Za-z0-9._:-]{1,128}$" };
  }
  const decision = value["decision"];
  if (decision !== "approved" && decision !== "denied") {
    return { ok: false, error: 'decision must be "approved" or "denied"' };
  }
  return { ok: true, value: { approvalId, decision } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknown(object: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) return `Unknown field: ${key}`;
  }
  return null;
}
