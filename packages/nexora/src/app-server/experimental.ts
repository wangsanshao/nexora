/**
 * Public entry for the experimental app-server (protocol revision 1).
 *
 * This subpath has its own version space: it is not covered by the stable
 * `jsonl/v1` compatibility promise and may change shape in minor releases.
 */
export { AppServer, snapshotFor } from "./server.js";
export type { AppServerOptions, AppServerThreadSummary } from "./server.js";
export {
  appServerCapabilities,
  appServerLimits,
  appServerMethods,
  appServerNotifications,
  appServerProtocol,
  appServerRevision,
  appServerUnsupportedMethods,
} from "../protocol/app-server/experimental.js";
export type { AppServerMethod, AppServerNotificationMethod } from "../protocol/app-server/experimental.js";
export type { AppServerNotification } from "../protocol/app-server/notifications.js";
export { appServerErrorCodes, jsonRpcErrorCodes } from "../protocol/app-server/errors.js";
export type { AppServerErrorCode, JsonRpcErrorObject } from "../protocol/app-server/errors.js";
