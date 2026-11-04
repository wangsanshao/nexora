import type { JsonValue } from "../../domain/json-value.js";

/** Standard JSON-RPC 2.0 codes. */
export const jsonRpcErrorCodes = Object.freeze({
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
});

/** Application-level codes carried in `error.data.code`. */
export const appServerErrorCodes = Object.freeze({
  unsupportedProtocolRevision: "unsupported_protocol_revision",
  threadNotFound: "thread_not_found",
  turnInProgress: "turn_in_progress",
  approvalNotFound: "approval_not_found",
  unsupportedMethod: "unsupported_method",
  backpressureOverflow: "backpressure_overflow",
  requestTooLarge: "request_too_large",
  serverBusy: "server_busy",
  serverClosed: "server_closed",
  notInitialized: "not_initialized",
  imageInputNotSupported: "image_input_not_supported",
});

export type AppServerErrorCode = (typeof appServerErrorCodes)[keyof typeof appServerErrorCodes];

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: JsonValue;
}

export function invalidParams(message: string): JsonRpcErrorObject {
  return { code: jsonRpcErrorCodes.invalidParams, message };
}

export function methodNotFound(method: string): JsonRpcErrorObject {
  return { code: jsonRpcErrorCodes.methodNotFound, message: `Unknown method: ${method}` };
}

export function applicationError(code: AppServerErrorCode, message: string): JsonRpcErrorObject {
  return { code: jsonRpcErrorCodes.invalidRequest, message, data: { code } };
}

export function internalError(message = "Internal error"): JsonRpcErrorObject {
  return { code: jsonRpcErrorCodes.internalError, message };
}

export const parseError: JsonRpcErrorObject = {
  code: jsonRpcErrorCodes.parseError,
  message: "Parse error",
};
