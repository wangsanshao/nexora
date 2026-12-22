import path from "node:path";
import { fileURLToPath } from "node:url";

import { normalizeModelPersistCode } from "../application/config/model-selection.js";
import type { AgentClient } from "../application/client/agent-client.js";
import type { AgentStreamDelta } from "../application/agent/stream-delta.js";
import {
  checkForUpdate as checkForUpdateService,
  runUpdate as runUpdateService,
  type RunUpdateOptions,
  type RunUpdateResult,
  type UpdateCheckOptions,
  type UpdateCheckResult,
  type UpdateTag,
} from "../application/update/update-service.js";
import { copyImageInputs } from "../application/agent/image-input.js";
import { createClipboardImageReader, type ClipboardImageOutcome } from "../adapters/images/clipboard-image-reader.js";
import { createClipboardWriter, type ClipboardWriteOutcome } from "../adapters/terminal/clipboard-writer.js";
import { ImageFileError, readImageFiles } from "../adapters/images/node-image-file-reader.js";
import { emptyCommandCatalog as emptyCatalog, type CommandLayer } from "../application/commands/catalog.js";
import type { CommandRuntime } from "../application/commands/invoke.js";
import type { PublicDraftEvent } from "../application/projection/public-draft-events.js";
import { imageInputLimits } from "../domain/image-input.js";
import { threadId as brandedThreadId, type ThreadId, type TurnStatus } from "../domain/model.js";
import { ModelProviderError } from "../ports/model-provider.js";
import type { Logger } from "../ports/logger.js";
import { InProcessTransport } from "../transports/in-process/in-process-transport.js";
import type { TuiApprovalController, TuiApprovalRequest } from "./approval-controller.js";
import type { BypassApprovalSwitch } from "../application/tools/bypass-approval-switch.js";
import type { ThreadCatalog, TuiThreadSummary } from "./catalog.js";
import { createUrlOpener, type UrlOpenOutcome } from "../adapters/terminal/url-opener.js";
import { buildHelpLines } from "./help.js";
import { InputHistoryStore } from "./input-history.js";
import { findLinks, isAllowedUrl } from "./linkify.js";
import type { TuiMcpServerSummary } from "./mcp-panel.js";
import { buildSlashTable, slashCommands, type SlashCommand } from "./slash-commands.js";
import { buildUsageView, type TuiUsageView } from "./status.js";
import { buildTranscript, type TuiEntry } from "./transcript.js";

export type TuiTurnStatus = TurnStatus | "idle";

/** Semantic tone for a one-line notice. Colour is a rendering detail, never the only carrier. */
export type TuiNoticeTone = "success" | "warning" | "danger" | "muted";

/** A one-line surface notice: the text plus the semantic tone it renders in. */
export interface TuiNotice {
  readonly text: string;
  readonly tone: TuiNoticeTone;
}

/** A newer release advertised by the startup update check. */
export interface TuiUpdateInfo {
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly tag: UpdateTag;
  readonly installCommand: string;
}

/** Focus mode over the tool entries: active plus the focused tool entry id. */
export interface TuiToolFocusState {
  readonly active: boolean;
  readonly id: string | null;
}

export interface TuiSessionView {
  readonly threadId: string;
  readonly status: TuiTurnStatus;
  readonly running: boolean;
  readonly entries: readonly TuiEntry[];
  readonly notice: TuiNotice | null;
  readonly approval: TuiApprovalRequest | null;
  readonly picker: TuiPickerState | null;
  /** Model picker rows; null when closed. */
  readonly modelPicker: TuiModelPickerState | null;
  /** The model the next Turn will use. */
  readonly model: { readonly provider: string; readonly id: string };
  readonly projection: boolean;
  readonly durabilityVerified: boolean;
  readonly durabilityTier: "none" | "process-crash" | "os-crash";
  readonly usage: TuiUsageView;
  /** Display names of the images that the next Turn will send. */
  readonly attachments: readonly string[];
  /** `/help` panel lines; null when closed. */
  readonly help: readonly string[] | null;
  /** `/mcp` panel snapshot; null when closed, an empty array is "no servers". */
  readonly mcpPanel: readonly TuiMcpServerSummary[] | null;
  /** `/mcp login` progress; null when no login is running or has run. */
  readonly mcpLogin: TuiMcpLoginState | null;
  /** `/skill` picker; null when closed. */
  readonly skillPicker: TuiSkillPickerState | null;
  /** `/commands` picker over the available custom commands; null when closed. */
  readonly commandPicker: TuiCommandPickerState | null;
  /** `/rule` panel snapshot; null when closed, an empty array is "no rules". */
  readonly rulePanel: readonly TuiRuleSummary[] | null;
  /** `/permissions` picker over the approval layer tiers; null when closed. */
  readonly permissionsPicker: TuiPermissionsPickerState | null;
  /** Browse mode over all transcript entries (display/copy/link state). */
  readonly toolFocus: TuiToolFocusState;
  /** Tool names dropped by the snapshot cap; empty means every tool is available. */
  readonly skippedTools: readonly string[];
  /**
   * How many transcript rows (display lines) the operator scrolled up from the
   * newest; 0 means the viewport follows the newest entry. Session-level so a
   * repaint (streaming delta) keeps the operator's place while reading history.
   */
  readonly scrollOffset: number;
  /** How many rows one wheel notch scrolls; adjustable via `/scroll-speed`. */
  readonly scrollSpeed: number;
  /**
   * True while the runtime approval bypass (Shift+Tab) is on: approval requests
   * auto-approve instead of queuing a confirmation card.
   */
  readonly bypass: boolean;
  /** Newer release found by the startup check; null when none or unavailable. */
  readonly updateAvailable?: TuiUpdateInfo | null;
}

export interface TuiPickerState {
  readonly items: readonly TuiThreadSummary[];
  readonly index: number;
}

/** One selectable model, flattened across providers. */
export interface TuiModelOption {
  readonly provider: string;
  readonly id: string;
  readonly kind: string;
  /** False when the provider has no credential; the row cannot be confirmed. */
  readonly available: boolean;
  /** Short capability hint, or null when nothing is worth saying. */
  readonly note: string | null;
}

export interface TuiModelPickerState {
  readonly items: readonly TuiModelOption[];
  readonly index: number;
}

/** One discovered user skill, trimmed to what the picker shows. */
export interface TuiSkillSummary {
  readonly name: string;
  readonly description: string;
}

/** One user rule file, by name; the panel never shows rule content. */
export interface TuiRuleSummary {
  readonly name: string;
}

export interface TuiSkillPickerState {
  readonly items: readonly TuiSkillSummary[];
  readonly index: number;
}

/** One discovered custom command, trimmed to what the `/commands` picker shows. */
export interface TuiCommandPickerItem {
  /** Command name without the leading slash. */
  readonly name: string;
  readonly description: string;
  readonly source: CommandLayer;
  readonly argumentHint?: string;
}

export interface TuiCommandPickerState {
  readonly items: readonly TuiCommandPickerItem[];
  readonly index: number;
}

/** One approval-layer tier the `/permissions` picker can select. */
export interface TuiPermissionTier {
  /** Stable tier id, used to distinguish the rows in tests and rendering. */
  readonly id: "interactive" | "bypass";
  readonly label: string;
  readonly description: string;
  /** The bypass state selecting this tier sets on the switch. */
  readonly bypass: boolean;
}

/** The two approval-layer tiers; profile selection is fixed at startup (ADR-0049/PolicyEngine). */
export interface TuiPermissionsPickerState {
  readonly items: readonly TuiPermissionTier[];
  readonly index: number;
}

/**
 * Progress of an in-TUI `/mcp login <server>`.
 *
 * - `awaiting-browser`: the authorization URL has been shown and the login is
 *   waiting for the browser callback (or to time out);
 * - `done`: the OAuth flow completed and the credentials were saved silently;
 * - `failed`: the login did not complete; `code` is the fixed failure code.
 */
export interface TuiMcpLoginState {
  readonly server: string;
  readonly phase: "awaiting-browser" | "done" | "failed";
  /** Fixed failure code; present only when `phase` is `failed`. */
  readonly code?: string;
}

/** The terminal result of one login run, as the TUI reports it. */
export type TuiMcpLoginOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string };

/**
 * Coalesces advisory delta refreshes into frames. Durable notifications never
 * go through this path: they flush immediately.
 */
export interface TuiDeltaScheduler {
  schedule(flush: () => void): void;
  cancel(): void;
}

export interface TuiSessionOptions {
  /** Whether the SQLite projection opened; the TUI only reports it. */
  readonly projection: boolean;
  /** Approval bridge; without it risky tools are denied by the resolver. */
  readonly approval?: TuiApprovalController;
  /** Source for the resume picker; without it the picker is unavailable. */
  readonly catalog?: ThreadCatalog;
  /** Opens another Thread; required to resume. */
  readonly openThread?: (threadId: ThreadId) => Promise<AgentClient>;
  /** One repaint per interval while tokens stream; defaults to 16 ms. */
  readonly notifyIntervalMs?: number;
  /** Test seam: replaces the timer used for delta coalescing. */
  readonly deltaScheduler?: TuiDeltaScheduler;
  readonly maxEntries?: number;
  readonly maxTextChars?: number;
  /**
   * How many transcript rows one wheel notch scrolls; seeds the in-session
   * value that `/scroll-speed` adjusts. Defaults to 3 (Claude Code default).
   */
  readonly scrollSpeed?: number;
  /**
   * Models the operator can switch to, with the one the client was opened
   * with. Absent means `/model` reports that switching is unavailable.
   */
  readonly models?: {
    readonly current: { readonly provider: string; readonly id: string };
    readonly options: readonly TuiModelOption[];
  };
  /**
   * Persists a confirmed model switch to the user configuration. Absent keeps
   * the switch session-only; a failure never throws or blocks the switch and
   * is surfaced as a notice with a fixed code.
   */
  readonly persistModel?: (selection: { provider: string; id: string }) => { ok: true } | { ok: false; code: string };
  /**
   * Startup image paths (`--image`, repeatable). They seed the same pending
   * attachment set as `/attach` before the first Turn is submitted.
   */
  readonly initialImagePaths?: readonly string[];
  /** Custom commands; absent means only the built-in commands exist. */
  readonly commands?: CommandRuntime;
  /** `commands.codexPrompts`, only so `/help` can say whether that directory is read. */
  readonly codexPrompts?: boolean;
  /** Snapshot of the MCP servers opened for this invocation, for `/mcp`. */
  readonly mcpServers?: readonly TuiMcpServerSummary[];
  /**
   * Runs the OAuth login for one server; absent means `/mcp login` reports that
   * it is unavailable. `onUrl` receives the authorization URL when it is shown,
   * so the surface can keep the fallback visible even though the browser is the
   * primary path.
   */
  readonly loginMcp?: (server: string, onUrl: (url: string) => void) => Promise<TuiMcpLoginOutcome>;
  /** User skills snapshot for `/skill`; absent means none were discovered. */
  readonly skills?: readonly TuiSkillSummary[];
  /** User rules snapshot for `/rule`; absent means none were discovered. */
  readonly rules?: readonly TuiRuleSummary[];
  /** Operational log; receives only that a command ran, its source and its size. */
  readonly logger?: Logger;
  /** Test seam: replaces bounded file reads for `/attach`. */
  readonly readImages?: (paths: readonly string[]) => readonly { readonly content: Uint8Array }[];
  /** Test seam: reads an image off the OS clipboard; defaults to osascript/xclip/wl-paste. */
  readonly readClipboardImage?: () => Promise<ClipboardImageOutcome>;
  /** Test seam: writes text to the OS clipboard; defaults to pbcopy/wl-copy/xclip/clip.exe + OSC 52. */
  readonly writeClipboard?: (text: string) => Promise<ClipboardWriteOutcome>;
  /** Runtime approval bypass switch; absent means Shift+Tab is unavailable. */
  readonly bypass?: BypassApprovalSwitch;
  /** Test seam: opens an http(s) URL in the browser; defaults to open/xdg-open/cmd start. */
  readonly openUrl?: (url: string) => Promise<UrlOpenOutcome>;
  /** Test seam: replaces the persistent input history store. */
  readonly inputHistory?: InputHistoryStore;
  /** Root directory scanned by the `@` mention picker; defaults to process.cwd(). */
  readonly mentionRoot?: string;
  /** JSON file backing input history; absent keeps history in memory only. */
  readonly inputHistoryPath?: string;
  /** Running CLI version used by the update check and `/update`. */
  readonly currentVersion?: string;
  /** State directory for the update check cache; absent skips caching. */
  readonly stateDir?: string;
  /** Whether startup checks for a newer version; defaults to true. */
  readonly updateCheck?: boolean;
  /** Environment checked for update-disable flags; defaults to process.env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Test seam: replaces the npm registry update check. */
  readonly updateChecker?: (options: UpdateCheckOptions) => Promise<UpdateCheckResult>;
  /** Test seam: replaces the update install run. */
  readonly updateRunner?: (options: RunUpdateOptions) => Promise<RunUpdateResult>;
}

const maxAttachmentNameChars = 64;

function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;
}

function defaultReadImages(paths: readonly string[]): readonly { readonly content: Uint8Array }[] {
  const read = readImageFiles(paths, { cwd: process.cwd() });
  // Attaching validates structure as well as bounds, so an unsupported file is
  // refused in the composer instead of failing the Turn after it is queued.
  copyImageInputs(read);
  return read.map((file) => ({ content: file.content }));
}

/**
 * Removes `[Image #N]` placeholders that correspond to attached clipboard
 * images from outgoing prompt text, tidying horizontal whitespace left behind.
 * Text without a matching placeholder is returned unchanged.
 */
export function stripImagePlaceholders(text: string, attachments: readonly string[]): string {
  const attached = new Set(attachments.filter((name) => /^\[Image #\d+\]$/u.test(name)));
  if (attached.size === 0) return text;
  let removed = false;
  const stripped = text.replace(/\[Image #\d+\]/gu, (match) => {
    if (!attached.has(match)) return match;
    removed = true;
    return "";
  });
  if (!removed) return text;
  return stripped.replace(/[ \t]{2,}/gu, " ").trim();
}

function attachmentName(filePath: string): string {
  const base = filePath.split(/[\\/]/).filter((part) => part.length > 0).at(-1) ?? filePath;
  return base.length > maxAttachmentNameChars ? `${base.slice(0, maxAttachmentNameChars - 1)}…` : base;
}

/** Image extensions that a pasted path may carry to be treated as an image path. */
const pastedImageExtensions = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff",
  ".heic", ".heif", ".avif", ".ico", ".jp2",
]);

/**
 * Converts a `file:` URL into a local path. `fileURLToPath` rejects POSIX-style
 * URLs such as `file:///tmp/shot.png` on Windows because they carry no drive
 * letter, so fall back to decoding the pathname into a path on the current
 * drive. Remote hosts other than `localhost` are only accepted when
 * `fileURLToPath` itself understands them (UNC paths on Windows).
 */
function fileUrlToLocalPath(url: URL): string | null {
  try {
    return fileURLToPath(url);
  } catch {
    if (url.hostname.length > 0 && url.hostname !== "localhost") return null;
    try {
      const pathname = decodeURIComponent(url.pathname);
      return path.isAbsolute(pathname) ? path.normalize(pathname) : null;
    } catch {
      return null;
    }
  }
}

function parsePastedImageToken(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  let token = trimmed;
  const quoted = (token.startsWith("\"") && token.endsWith("\""))
    || (token.startsWith("'") && token.endsWith("'"));
  if (quoted) {
    if (token.length < 2) return null;
    token = token.slice(1, -1).trim();
  } else if (/\s/u.test(token)) {
    // A line containing whitespace is ordinary prose, not a single path.
    return null;
  }
  if (token.length === 0) return null;
  let extension: string;
  if (token.startsWith("file://")) {
    try {
      const url = new URL(token);
      if (url.protocol !== "file:") return null;
      extension = path.extname(url.pathname).toLowerCase();
      if (!pastedImageExtensions.has(extension)) return null;
      return fileUrlToLocalPath(url) ?? token;
    } catch {
      return null;
    }
  }
  extension = path.extname(token).toLowerCase();
  return pastedImageExtensions.has(extension) ? token : null;
}

/**
 * Parses pasted text that consists only of image file paths (one per line,
 * optionally quoted, absolute, relative to the working directory, or a
 * `file://` URL). Returns null when the text is ordinary prose or contains
 * any line that is not an image path, so the caller keeps it as text.
 */
export function parsePastedImagePaths(text: string): readonly string[] | null {
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const paths: string[] = [];
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const token = parsePastedImageToken(line);
    if (token === null) return null;
    paths.push(token);
  }
  return paths.length === 0 ? null : paths;
}

function attachmentFailureNotice(error: unknown): string {
  if (error instanceof ImageFileError) {
    if (error.code === "image_file_count_exceeded") return "At most 4 images per Turn";
    if (error.code === "image_file_too_large" || error.code === "image_file_total_bytes_exceeded") {
      return "Images exceed the per-Turn size limit";
    }
    if (error.code === "image_file_empty" || error.code === "image_file_changed") return "Image could not be read";
  }
  if (error instanceof ModelProviderError) {
    const code = "code" in error.failure ? error.failure.code : "";
    if (code === "image_bytes_exceeded" || code === "image_request_limits_exceeded") return "Images exceed the per-Turn size limit";
    if (code === "image_count_exceeded") return "At most 4 images per Turn";
    if (code === "image_dimensions_exceeded") return "Image dimensions are too large";
    return "Only static PNG, JPEG or WebP images are supported";
  }
  return "Image could not be read";
}

function turnFailureNotice(error: unknown): string {
  if (error instanceof ModelProviderError) {
    const code = "code" in error.failure ? error.failure.code : "";
    if (code === "image_input_not_supported") return "The selected model does not accept images";
    if (code === "image_storage_not_supported") return "This Thread cannot store images";
    if (code === "image_request_limits_exceeded" || code === "image_bytes_exceeded") return "Images exceed the per-Turn size limit";
    if (code === "image_count_exceeded") return "At most 4 images per Turn";
    if (typeof code === "string" && code.startsWith("image_")) return "Images could not be attached";
  }
  return "Turn failed before it could be persisted";
}

const activeStatuses: ReadonlySet<TurnStatus> = new Set<TurnStatus>([
  "queued",
  "preparing",
  "sampling",
  "executingTools",
  "awaitingApproval",
  "compacting",
]);

const maxPartialChars = 8_000;
const maxPartials = 8;

/** Visible text parts of an entry in reading order, used for copy and link lookup. */
function entryTextParts(entry: TuiEntry): readonly string[] {
  if (entry.kind === "tool_call") {
    const head = [entry.title, entry.summary ?? ""].filter((part) => part.length > 0).join(" ");
    return [head, ...(entry.details ?? []), ...(entry.outputLines ?? [])].filter((part) => part.length > 0);
  }
  return [entry.text, ...(entry.details ?? [])].filter((part) => part.length > 0);
}

/** Plain-text rendering of one transcript entry (no styling or prefixes). */
function entryPlainText(entry: TuiEntry): string {
  return entryTextParts(entry).join("\n");
}

/** First http(s) link inside an entry, or null when there is none. */
function entryFirstLink(entry: TuiEntry): string | null {
  for (const part of entryTextParts(entry)) {
    for (const match of findLinks(part)) {
      if (isAllowedUrl(match.url)) return match.url;
    }
  }
  return null;
}

/**
 * Caps a streaming partial to its newest `maxChars` characters, marking any
 * dropped older content with a leading ellipsis. Streaming must keep the tail
 * (the newest tokens) so the bottom never freezes into a bare "…" while the
 * reply keeps growing; the ellipsis marks the cut point at the top instead.
 */
export function capPartialText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `…${text.slice(text.length - maxChars)}`;
}

const defaultNotifyIntervalMs = 16;

/**
 * The two approval-layer tiers the `/permissions` picker exposes. The
 * permission profile (PolicyEngine) is fixed at startup; these rows only flip
 * the runtime approval layer between interactive confirmation and auto-approve.
 */
const permissionTiers: readonly TuiPermissionTier[] = Object.freeze([
  { id: "interactive", label: "Ask for approval", description: "risky tools queue for confirmation", bypass: false },
  { id: "bypass", label: "Bypass approvals", description: "auto-approve every approval request", bypass: true },
]);

/** Default wheel scroll speed in rows, aligned with Claude Code's `scroll-speed=3`. */
export const defaultScrollSpeed = 3;
/** Inclusive bounds for `/scroll-speed`; out-of-range or non-numeric values are refused. */
export const scrollSpeedMin = 1;
export const scrollSpeedMax = 1_000;

/**
 * Parses a `/scroll-speed` argument or the `CLAUDE_CODE_SCROLL_SPEED` value.
 * Returns null for anything that is not a plain integer within bounds, so both
 * the command and the env-var seed share one rejection rule.
 */
export function parseScrollSpeed(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < scrollSpeedMin || parsed > scrollSpeedMax) return null;
  return parsed;
}

/** Human-readable reason for a failed `/update` run. */
function updateFailureText(result: Extract<RunUpdateResult, { readonly status: "error" }>): string {
  switch (result.reason) {
    case "disabled":
      return "Update checks are disabled";
    case "timeout":
      return "Update failed: npm install timed out";
    case "spawn_error":
      return "Update failed: could not start npm";
    case "install_failed":
      return "Update failed: npm install failed";
    case "invalid_current_version":
      return "Update failed: current version is invalid";
    case "missing_dist_tags":
      return "Update failed: no release found on npm";
    case "invalid_response":
      return "Update failed: invalid npm registry response";
    case "network_error":
      return "Update failed: cannot reach npm registry";
    default:
      return result.reason.startsWith("http_")
        ? `Update failed: npm registry returned ${result.reason.slice("http_".length)}`
        : `Update failed: ${result.reason}`;
  }
}

function createTimerScheduler(intervalMs: number): TuiDeltaScheduler {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule(flush) {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        flush();
      }, intervalMs);
      timer.unref?.();
    },
    cancel() {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
    },
  };
}

interface PartialEntry {
  readonly turnId: string;
  readonly kind: "text" | "reasoning";
  text: string;
}

/**
 * Surface controller for the TUI: owns the transport, turns transport
 * notifications into view refreshes, and derives the transcript from the
 * authoritative Thread snapshot instead of from protocol payloads.
 */
export class TuiSession {
  #client: AgentClient;
  #transport: InProcessTransport;
  readonly #options: TuiSessionOptions;
  readonly #listeners = new Set<() => void>();
  readonly #partials = new Map<string, PartialEntry>();
  #notice: TuiNotice | null = null;
  #closed = false;
  #pump: Promise<void> | null = null;
  #deltaUnsubscribe: (() => void) | null = null;
  #approvalUnsubscribe: (() => void) | null = null;
  #picker: TuiPickerState | null = null;
  #modelPicker: TuiModelPickerState | null = null;
  #modelSelection: { readonly provider: string; readonly id: string } | null = null;
  #help: readonly string[] | null = null;
  readonly #mcpServers: readonly TuiMcpServerSummary[];
  #mcpPanel: readonly TuiMcpServerSummary[] | null = null;
  #mcpLogin: TuiMcpLoginState | null = null;
  readonly #skills: readonly TuiSkillSummary[];
  readonly #rules: readonly TuiRuleSummary[];
  #skillPicker: TuiSkillPickerState | null = null;
  #commandPicker: TuiCommandPickerState | null = null;
  #rulePanel: readonly TuiRuleSummary[] | null = null;
  #permissionsPicker: TuiPermissionsPickerState | null = null;
  /** Tool entries the operator expanded this session, keyed by entry id. Never persisted. */
  readonly #expandedTools = new Set<string>();
  /** Whether browse mode is active; entered only while the surface is idle. */
  #toolFocusActive = false;
  /** The focused entry id while browse mode is active; null when none. */
  #focusedToolId: string | null = null;
  /** How many transcript rows the operator scrolled up from the newest; 0 = follow. */
  #scrollOffset = 0;
  /** Rows per wheel notch; session-mutable via `/scroll-speed`, never persisted. */
  #scrollSpeed: number;
  /**
   * True from the moment a submit starts until its Turn ends. It covers the gap
   * before the Turn exists, so a second submit in that gap is refused; it is not
   * part of the view, whose `running` keeps meaning "a Turn is active".
   */
  #submitting = false;
  readonly #deltaScheduler: TuiDeltaScheduler;
  #flushPending = false;
  readonly #readImages: (paths: readonly string[]) => readonly { readonly content: Uint8Array }[];
  readonly #readClipboardImage: () => Promise<ClipboardImageOutcome>;
  readonly #writeClipboard: (text: string) => Promise<ClipboardWriteOutcome>;
  readonly #openUrl: (url: string) => Promise<UrlOpenOutcome>;
  readonly #inputHistory: InputHistoryStore;
  /** Index into history entries while browsing; null means the composer draft is live. */
  #historyCursor: number | null = null;
  /** Composer text saved when history browsing begins, restored past the newest entry. */
  #historyDraft = "";
  #attachmentPaths: readonly string[] = [];
  #attachments: readonly { readonly name: string; readonly content: Uint8Array }[] = [];
  /** Clipboard images, kept apart from paths so a later `/attach` re-read never loses them. */
  #clipboardImages: readonly { readonly name: string; readonly content: Uint8Array }[] = [];
  #updateAvailable: TuiUpdateInfo | null = null;
  #updateCheckStarted = false;
  #updating = false;
  readonly #updateChecker: (options: UpdateCheckOptions) => Promise<UpdateCheckResult>;
  readonly #updateRunner: (options: RunUpdateOptions) => Promise<RunUpdateResult>;

  constructor(client: AgentClient, options: TuiSessionOptions) {
    this.#client = client;
    this.#transport = new InProcessTransport(client);
    this.#options = options;
    this.#mcpServers = options.mcpServers ?? [];
    this.#skills = options.skills ?? [];
    this.#rules = [...(options.rules ?? [])].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    this.#readImages = options.readImages ?? defaultReadImages;
    this.#readClipboardImage = options.readClipboardImage ?? createClipboardImageReader();
    this.#writeClipboard = options.writeClipboard ?? createClipboardWriter();
    this.#openUrl = options.openUrl ?? createUrlOpener();
    this.#inputHistory = options.inputHistory ?? new InputHistoryStore(
      options.inputHistoryPath === undefined ? {} : { filePath: options.inputHistoryPath },
    );
    this.#deltaScheduler = options.deltaScheduler ?? createTimerScheduler(options.notifyIntervalMs ?? defaultNotifyIntervalMs);
    this.#scrollSpeed = options.scrollSpeed ?? defaultScrollSpeed;
    this.#updateChecker = options.updateChecker ?? checkForUpdateService;
    this.#updateRunner = options.updateRunner ?? runUpdateService;
    this.#approvalUnsubscribe = this.#options.approval?.onChange(() => this.#notify()) ?? null;
    this.#bindTransport();
    if (this.#options.initialImagePaths !== undefined && this.#options.initialImagePaths.length > 0) {
      this.attachImages(this.#options.initialImagePaths);
    }
  }

  /**
   * Whether a Turn is running or being started. The in-flight flag is checked
   * first and on its own: `view()` reads the Thread, which throws while the
   * actor is committing, and that is exactly when a submit has just begun.
   */
  #busy(): boolean {
    return this.#submitting || this.view().running;
  }

  get threadId(): string {
    return this.#client.threadId;
  }

  /** Project root the `@` mention picker scans. */
  mentionRoot(): string {
    return this.#options.mentionRoot ?? process.cwd();
  }

  view(): TuiSessionView {
    const state = this.#client.snapshot();
    const turn = state?.turns.at(-1) ?? null;
    const status: TuiTurnStatus = turn?.status ?? "idle";
    const durability = this.#client.durability;
    const entries = [
      ...buildTranscript(state, {
        ...(this.#options.maxEntries === undefined ? {} : { maxEntries: this.#options.maxEntries }),
        ...(this.#options.maxTextChars === undefined ? {} : { maxTextChars: this.#options.maxTextChars }),
      }),
      ...this.#partialEntries(),
    ].map((entry) => (entry.kind === "tool_call" && this.#expandedTools.has(entry.id)
      ? { ...entry, expanded: true }
      : entry));
    return {
      threadId: this.#client.threadId,
      status,
      running: turn ? activeStatuses.has(turn.status) : false,
      entries,
      notice: this.#notice,
      approval: this.#options.approval?.current() ?? null,
      picker: this.#picker,
      modelPicker: this.#modelPicker,
      model: this.model,
      projection: this.#options.projection,
      durabilityVerified: durability.tier === "os-crash",
      durabilityTier: durability.tier,
      usage: buildUsageView(state, this.#client.contextWindow, this.model.id),
      attachments: [...this.#attachments, ...this.#clipboardImages].map((attachment) => attachment.name),
      help: this.#help,
      mcpPanel: this.#mcpPanel,
      mcpLogin: this.#mcpLogin,
      skillPicker: this.#skillPicker,
      commandPicker: this.#commandPicker,
      rulePanel: this.#rulePanel,
      permissionsPicker: this.#permissionsPicker,
      toolFocus: { active: this.#toolFocusActive, id: this.#focusedToolId },
      skippedTools: this.#client.skippedTools(),
      scrollOffset: this.#scrollOffset,
      scrollSpeed: this.#scrollSpeed,
      bypass: this.#options.bypass?.bypass ?? false,
      updateAvailable: this.#updateAvailable,
    };
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Starts a Turn with `text`. `notice` is shown while it runs (a command uses
   * it to say how large its expansion was); a failure replaces it.
   */
  async submit(text: string, options: { readonly notice?: string } = {}): Promise<void> {
    if (this.#closed) return;
    if (this.#busy()) {
      this.#notice = { text: "A Turn is already running", tone: "warning" };
      this.#notify();
      return;
    }
    const attached = [...this.#attachments, ...this.#clipboardImages];
    const images = attached.map((attachment) => ({ content: attachment.content }));
    // Inline `[Image #N]` placeholders are composer affordances: the images ride
    // in the Turn's `images` payload, so the sent prompt carries plain text.
    const cleanText = stripImagePlaceholders(text, attached.map((attachment) => attachment.name));
    if (cleanText.length === 0 && images.length === 0) return;
    this.#inputHistory.record(cleanText);
    this.#historyCursor = null;
    this.#historyDraft = "";
    this.#notice = options.notice === undefined ? null : { text: options.notice, tone: "muted" };
    // Set before the first await, so a second submit in the same tick is refused.
    this.#submitting = true;
    // A new Turn follows the newest entry even if the operator was reading history.
    this.#scrollOffset = 0;
    this.#notify();
    try {
      // The selection only takes effect for Turns submitted after it changed.
      const selection = this.#modelSelection;
      const overrides = selection === null ? {} : { configOverrides: { model: selection } };
      const result = await this.#transport.runTurn(cleanText, {
        ...overrides,
        ...(images.length > 0 ? { images } : {}),
      });
      if (result.status === "failed") {
        const code = result.failure?.code ?? "unknown";
        const message = result.failure?.message;
        this.#notice = {
          text: message !== undefined && message.length > 0 && message !== code
            ? `Turn failed: ${code} — ${message}`
            : `Turn failed: ${code}`,
          tone: "danger",
        };
      } else if (result.status === "recoverable") {
        this.#notice = { text: "Turn is recoverable; rerun 'nexora thread resume'", tone: "warning" };
      }
    } catch (error) {
      this.#notice = { text: turnFailureNotice(error), tone: "danger" };
    } finally {
      this.#submitting = false;
      this.#attachments = [];
      this.#attachmentPaths = [];
      this.#clipboardImages = [];
      this.#notify();
    }
  }

  /** Snapshot of submitted input history, oldest to newest. */
  inputHistoryEntries(): readonly string[] {
    return this.#inputHistory.entries();
  }

  /**
   * Recalls the previous (older) history entry. The first call enters browsing
   * from the newest entry and saves `draft`; once at the oldest entry the same
   * entry is returned. Returns null when history is empty.
   */
  historyPrevious(draft: string): string | null {
    if (this.#closed) return null;
    const entries = this.#inputHistory.entries();
    if (entries.length === 0) return null;
    if (this.#historyCursor === null) {
      this.#historyDraft = draft;
      this.#historyCursor = entries.length - 1;
    } else if (this.#historyCursor > 0) {
      this.#historyCursor -= 1;
    }
    return entries[Math.min(this.#historyCursor, entries.length - 1)] ?? null;
  }

  /**
   * Recalls the next (newer) history entry while browsing. Pressing it past the
   * newest entry restores the saved draft and exits browsing. Returns null when
   * not browsing.
   */
  historyNext(): string | null {
    if (this.#closed) return null;
    if (this.#historyCursor === null) return null;
    const entries = this.#inputHistory.entries();
    if (this.#historyCursor >= entries.length - 1) {
      const draft = this.#historyDraft;
      this.#historyCursor = null;
      this.#historyDraft = "";
      return draft;
    }
    this.#historyCursor += 1;
    return entries[this.#historyCursor] ?? null;
  }

  /** Leaves history browsing without discarding stored entries. */
  resetHistoryNavigation(): void {
    this.#historyCursor = null;
    this.#historyDraft = "";
  }

  /** The command table for completion: built-ins, then the custom commands found so far. */
  slashCommands(): readonly SlashCommand[] {
    const runtime = this.#options.commands;
    return runtime === undefined ? slashCommands : buildSlashTable(runtime.catalog());
  }

  /** Rescans the command directories (rate limited) and repaints when something changed. */
  refreshCommands(): void {
    const runtime = this.#options.commands;
    if (this.#closed || runtime === undefined) return;
    const before = runtime.catalog();
    if (runtime.refresh() !== before) this.#notify();
  }

  openHelp(): void {
    if (this.#closed) return;
    const runtime = this.#options.commands;
    this.#help = buildHelpLines({
      catalog: runtime === undefined ? emptyCatalog : runtime.refresh(),
      codexPrompts: this.#options.codexPrompts ?? false,
    });
    this.#notice = null;
    this.#notify();
  }

  closeHelp(): void {
    if (this.#help === null) return;
    this.#help = null;
    this.#notify();
  }

  /** Opens the read-only `/mcp` panel on the invocation's server snapshot. */
  openMcpPanel(): void {
    if (this.#closed) return;
    this.#mcpPanel = this.#mcpServers;
    this.#notice = null;
    this.#notify();
  }

  closeMcpPanel(): void {
    if (this.#mcpPanel === null) return;
    this.#mcpPanel = null;
    this.#notify();
  }

  /**
   * Starts the OAuth login for one server and tracks its progress in `mcpLogin`.
   * The browser is the primary path; the authorization URL is still surfaced
   * through the notice so a failed launch leaves the fallback on screen.
   */
  async loginMcp(server: string): Promise<void> {
    if (this.#closed) return;
    const run = this.#options.loginMcp;
    if (run === undefined) {
      this.#notice = { text: "MCP login is unavailable", tone: "warning" };
      this.#notify();
      return;
    }
    if (this.#busy()) {
      this.#notice = { text: "Interrupt the Turn before logging in", tone: "warning" };
      this.#notify();
      return;
    }
    if (this.#mcpLogin?.phase === "awaiting-browser") {
      this.#notice = { text: `A login for ${this.#mcpLogin.server} is already in progress`, tone: "warning" };
      this.#notify();
      return;
    }
    this.#mcpLogin = { server, phase: "awaiting-browser" };
    this.#notice = { text: `Opening browser to authorize ${server}…`, tone: "muted" };
    this.#notify();
    let outcome: TuiMcpLoginOutcome;
    try {
      outcome = await run(server, (url) => {
        if (this.#closed) return;
        this.#mcpLogin = { server, phase: "awaiting-browser" };
        this.#notice = { text: `Authorize ${server} in your browser: ${url}`, tone: "warning" };
        this.#notify();
      });
    } catch {
      outcome = { ok: false, code: "mcp_login_failed" };
    }
    if (this.#closed) return;
    if (outcome.ok) {
      this.#mcpLogin = { server, phase: "done" };
      this.#notice = { text: `MCP ${server} authenticated`, tone: "success" };
    } else {
      this.#mcpLogin = { server, phase: "failed", code: outcome.code };
      this.#notice = { text: `MCP login failed: ${outcome.code}`, tone: "danger" };
    }
    this.#notify();
  }

  /** Opens the `/skill` picker on the invocation's skill snapshot, even when empty. */
  openSkillPicker(): boolean {
    if (this.#closed) return false;
    this.#skillPicker = { items: this.#skills, index: 0 };
    this.#notice = null;
    this.#notify();
    return true;
  }

  moveSkillPicker(delta: number): boolean {
    const picker = this.#skillPicker;
    if (!picker || picker.items.length === 0) return false;
    const index = Math.min(Math.max(picker.index + delta, 0), picker.items.length - 1);
    this.#skillPicker = { items: picker.items, index };
    this.#notify();
    return true;
  }

  closeSkillPicker(): void {
    if (!this.#skillPicker) return;
    this.#skillPicker = null;
    this.#notify();
  }

  /**
   * Confirms the highlighted skill and returns its name, so the caller can fill
   * the composer with the `$name` sigil. Nothing is sent here.
   */
  confirmSkillPicker(): string | null {
    const picker = this.#skillPicker;
    const item = picker?.items[picker.index];
    if (!item) return null;
    this.#skillPicker = null;
    this.#notice = null;
    this.#notify();
    return item.name;
  }

  /**
   * Opens the `/commands` picker over every usable custom command in catalog
   * order. The runtime is refreshed first (rate-limited inside the runtime) so
   * newly added files show up; without a runtime the picker opens empty so the
   * surface can explain that nothing was found.
   */
  openCommandPicker(): boolean {
    if (this.#closed) return false;
    const runtime = this.#options.commands;
    const commands = runtime === undefined ? [] : runtime.refresh().commands;
    this.#commandPicker = {
      items: commands.map((command) => ({
        name: command.name,
        description: command.description,
        source: command.layer,
        ...(command.argumentHint === undefined ? {} : { argumentHint: command.argumentHint }),
      })),
      index: 0,
    };
    this.#notice = null;
    this.#notify();
    return true;
  }

  moveCommandPicker(delta: number): boolean {
    const picker = this.#commandPicker;
    if (!picker || picker.items.length === 0) return false;
    const index = Math.min(Math.max(picker.index + delta, 0), picker.items.length - 1);
    this.#commandPicker = { items: picker.items, index };
    this.#notify();
    return true;
  }

  closeCommandPicker(): void {
    if (!this.#commandPicker) return;
    this.#commandPicker = null;
    this.#notify();
  }

  /**
   * Confirms the highlighted custom command and returns its bare name so the
   * caller can insert `/<name> ` into the composer. Nothing is sent or run.
   */
  confirmCommandPicker(): string | null {
    const picker = this.#commandPicker;
    const item = picker?.items[picker.index];
    if (!item) return null;
    this.#commandPicker = null;
    this.#notice = null;
    this.#notify();
    return item.name;
  }

  /** Opens the read-only `/rule` panel on the invocation's rule snapshot. */
  openRulePanel(): void {
    if (this.#closed) return;
    this.#rulePanel = this.#rules;
    this.#notice = null;
    this.#notify();
  }

  closeRulePanel(): void {
    if (this.#rulePanel === null) return;
    this.#rulePanel = null;
    this.#notify();
  }

  /**
   * Opens the `/permissions` picker over the two approval-layer tiers. The
   * highlight starts on the currently active tier so the picker reflects the
   * live state; the permission profile itself is fixed at startup and is never
   * changed here, only the approval layer.
   */
  openPermissionsPicker(): boolean {
    if (this.#closed) return false;
    const bypass = this.#options.bypass?.bypass ?? false;
    const index = Math.max(0, permissionTiers.findIndex((tier) => tier.bypass === bypass));
    this.#permissionsPicker = { items: permissionTiers, index };
    this.#notice = null;
    this.#notify();
    return true;
  }

  movePermissionsPicker(delta: number): boolean {
    const picker = this.#permissionsPicker;
    if (!picker || picker.items.length === 0) return false;
    const index = Math.min(Math.max(picker.index + delta, 0), picker.items.length - 1);
    this.#permissionsPicker = { items: picker.items, index };
    this.#notify();
    return true;
  }

  closePermissionsPicker(): void {
    if (!this.#permissionsPicker) return;
    this.#permissionsPicker = null;
    this.#notify();
  }

  /**
   * Confirms the highlighted tier and sets the bypass switch to its state. The
   * notice mirrors `toggleBypass`, so `/permissions` and Shift+Tab stay one
   * consistent surface. Without a wired switch the tiers are still shown but
   * nothing changes.
   */
  confirmPermissionsPicker(): boolean {
    const picker = this.#permissionsPicker;
    const item = picker?.items[picker.index];
    if (!item) return false;
    this.#permissionsPicker = null;
    const bypass = this.#options.bypass;
    if (bypass) {
      const enabled = bypass.set(item.bypass);
      this.#notice = enabled
        ? { text: "bypass ON — approvals auto-approved", tone: "danger" }
        : { text: "bypass OFF — approvals require confirmation", tone: "muted" };
    } else {
      this.#notice = { text: "Permissions are fixed for this session", tone: "muted" };
    }
    this.#notify();
    return true;
  }

  /**
   * Enters or exits browse mode (Ctrl+G). Browse mode covers every entry kind
   * (user / agent / reasoning / tool_call). Entering requires an idle surface
   * (no modal open and no Turn running) and at least one entry. Returns true
   * only when it entered browse mode; exiting always returns false.
   */
  toggleToolFocus(): boolean {
    if (this.#closed) return false;
    if (this.#toolFocusActive) {
      this.closeToolFocus();
      return false;
    }
    const view = this.view();
    if (this.#submitting || view.running || this.#modalOpen(view)) return false;
    const first = view.entries[0];
    if (first === undefined) return false;
    this.#toolFocusActive = true;
    this.#focusedToolId = first.id;
    this.#notify();
    return true;
  }

  /** Moves focus by `delta` among all entries, wrapping around. */
  moveToolFocus(delta: number): boolean {
    if (this.#closed || !this.#toolFocusActive) return false;
    const ids = this.view().entries.map((entry) => entry.id);
    if (ids.length === 0) {
      this.closeToolFocus();
      return false;
    }
    const current = ids.indexOf(this.#focusedToolId ?? "");
    const base = current < 0 ? 0 : current;
    const next = (((base + delta) % ids.length) + ids.length) % ids.length;
    this.#focusedToolId = ids[next]!;
    this.#notify();
    return true;
  }

  /** Expands or collapses the focused entry when it is a tool call. */
  toggleFocusedTool(): boolean {
    if (this.#closed || !this.#toolFocusActive) return false;
    const id = this.#focusedToolId;
    if (id === null) return false;
    const entry = this.view().entries.find((candidate) => candidate.id === id);
    if (entry?.kind !== "tool_call") return false;
    if (this.#expandedTools.has(id)) this.#expandedTools.delete(id);
    else this.#expandedTools.add(id);
    this.#notify();
    return true;
  }

  /** Exits browse mode (Esc). */
  closeToolFocus(): void {
    if (this.#closed || !this.#toolFocusActive) return;
    this.#toolFocusActive = false;
    this.#focusedToolId = null;
    this.#notify();
  }

  /** The currently focused entry during browse mode, or undefined. */
  #focusedEntry(): TuiEntry | undefined {
    if (!this.#toolFocusActive || this.#focusedToolId === null) return undefined;
    const id = this.#focusedToolId;
    return this.view().entries.find((entry) => entry.id === id);
  }

  async #copyText(text: string, successText: string): Promise<boolean> {
    if (this.#closed) return false;
    let outcome: ClipboardWriteOutcome;
    try {
      outcome = await this.#writeClipboard(text);
    } catch {
      outcome = { status: "failed" };
    }
    if (this.#closed) return false;
    switch (outcome.status) {
      case "ok":
        this.#notice = { text: successText, tone: "success" };
        break;
      case "no_command":
        this.#notice = { text: `Install ${outcome.program} to copy to the clipboard`, tone: "warning" };
        break;
      case "unsupported_platform":
        this.#notice = { text: "Clipboard copy is not supported on this platform", tone: "warning" };
        break;
      case "failed":
        this.#notice = { text: "Clipboard could not be written", tone: "danger" };
        break;
    }
    this.#notify();
    return outcome.status === "ok";
  }

  /** `y`: copies the focused entry's plain text to the clipboard. */
  async copyFocusedEntry(): Promise<boolean> {
    if (this.#closed || !this.#toolFocusActive) return false;
    const entry = this.#focusedEntry();
    if (entry === undefined) return false;
    const text = entryPlainText(entry);
    if (text.length === 0) {
      this.#notice = { text: "Nothing to copy", tone: "warning" };
      this.#notify();
      return false;
    }
    return this.#copyText(text, "Copied entry to clipboard");
  }

  /** `Shift+Y`: copies the whole conversation's plain text to the clipboard. */
  async copyConversation(): Promise<boolean> {
    if (this.#closed || !this.#toolFocusActive) return false;
    const text = this.view().entries
      .map(entryPlainText)
      .filter((part) => part.length > 0)
      .join("\n\n");
    if (text.length === 0) {
      this.#notice = { text: "Nothing to copy", tone: "warning" };
      this.#notify();
      return false;
    }
    return this.#copyText(text, "Copied conversation to clipboard");
  }

  /** `c`: copies the first http(s) link inside the focused entry. */
  async copyFocusedEntryLink(): Promise<boolean> {
    if (this.#closed || !this.#toolFocusActive) return false;
    const entry = this.#focusedEntry();
    if (entry === undefined) return false;
    const url = entryFirstLink(entry);
    if (url === null) {
      this.#notice = { text: "No link in this entry", tone: "warning" };
      this.#notify();
      return false;
    }
    return this.#copyText(url, "Copied link to clipboard");
  }

  /** `o`: opens the first http(s) link inside the focused entry. */
  async openFocusedEntryLink(): Promise<boolean> {
    if (this.#closed || !this.#toolFocusActive) return false;
    const entry = this.#focusedEntry();
    if (entry === undefined) return false;
    const url = entryFirstLink(entry);
    if (url === null) {
      this.#notice = { text: "No link in this entry", tone: "warning" };
      this.#notify();
      return false;
    }
    let outcome: UrlOpenOutcome;
    try {
      outcome = await this.#openUrl(url);
    } catch {
      outcome = { status: "failed" };
    }
    if (this.#closed) return false;
    switch (outcome.status) {
      case "ok":
        this.#notice = { text: "Opened link in browser", tone: "success" };
        break;
      case "invalid_scheme":
        this.#notice = { text: "Only http and https links can be opened", tone: "danger" };
        break;
      case "no_command":
        this.#notice = { text: `Install ${outcome.program} to open links`, tone: "warning" };
        break;
      case "unsupported_platform":
        this.#notice = { text: "Opening links is not supported on this platform", tone: "warning" };
        break;
      case "failed":
        this.#notice = { text: "Link could not be opened", tone: "danger" };
        break;
    }
    this.#notify();
    return outcome.status === "ok";
  }

  /**
   * Scrolls the transcript viewport up (positive `delta`) or down (negative)
   * by display rows. The upper bound is applied when the window is computed
   * (it depends on the row budget and the entries' line heights); here the
   * offset is only kept from going below "follow the newest entry".
   */
  scrollTranscript(delta: number): void {
    if (this.#closed) return;
    this.#scrollOffset = Math.max(0, this.#scrollOffset + delta);
    this.#notify();
  }

  /** Returns to the newest entry (offset 0), used by Ctrl+End and the jump-to-bottom hint. */
  jumpToBottom(): void {
    if (this.#closed || this.#scrollOffset === 0) return;
    this.#scrollOffset = 0;
    this.#notify();
  }

  /**
   * Handles `/scroll-speed` and `/scroll-speed <n>`. A bare command reports the
   * current value; an argument sets it when it parses to an in-bounds integer,
   * otherwise a notice explains the rejection. Always returns true (the command
   * is ours even when the value was refused).
   */
  applyScrollSpeed(text: string): boolean {
    const trimmed = text.trim();
    if (/^\S+/u.exec(trimmed)?.[0] !== "/scroll-speed") return false;
    const rest = trimmed.slice("/scroll-speed".length).trim();
    if (rest.length === 0) {
      this.#notice = { text: `Scroll speed: ${this.#scrollSpeed} line${this.#scrollSpeed === 1 ? "" : "s"} per notch`, tone: "muted" };
      this.#notify();
      return true;
    }
    const parsed = parseScrollSpeed(rest);
    if (parsed === null) {
      this.#notice = { text: `Scroll speed must be a whole number between ${scrollSpeedMin} and ${scrollSpeedMax}`, tone: "warning" };
      this.#notify();
      return true;
    }
    this.#scrollSpeed = parsed;
    this.#notice = { text: `Scroll speed: ${parsed} line${parsed === 1 ? "" : "s"} per notch`, tone: "muted" };
    this.#notify();
    return true;
  }

  /**
   * Startup version check. Runs asynchronously without blocking the first
   * frame; only an available update is surfaced (through `view().updateAvailable`),
   * everything else stays silent. Skipped when disabled or when no version was
   * supplied; without `stateDir` the check simply does not cache.
   */
  async checkForUpdate(): Promise<void> {
    if (this.#closed) return;
    const currentVersion = this.#options.currentVersion;
    if (currentVersion === undefined) return;
    if (this.#options.updateCheck === false) return;
    if (this.#updateCheckStarted) return;
    this.#updateCheckStarted = true;
    let result: UpdateCheckResult;
    try {
      result = await this.#updateChecker({
        currentVersion,
        ...(this.#options.stateDir === undefined ? {} : { stateDir: this.#options.stateDir }),
        ...(this.#options.env === undefined ? {} : { env: this.#options.env }),
      });
    } catch {
      return;
    }
    if (this.#closed || result.status !== "available") return;
    this.#updateAvailable = {
      currentVersion: result.currentVersion,
      latestVersion: result.latestVersion,
      tag: result.tag,
      installCommand: result.installCommand,
    };
    this.#notify();
  }

  /**
   * `/update`: checks for and installs the applicable release, reporting the
   * outcome through the existing notice line. Refused while a Turn is running
   * or another update is in progress.
   */
  async runUpdate(): Promise<void> {
    if (this.#closed) return;
    if (this.#busy()) {
      this.#notice = { text: "A Turn is already running", tone: "warning" };
      this.#notify();
      return;
    }
    if (this.#updating) {
      this.#notice = { text: "An update is already in progress", tone: "warning" };
      this.#notify();
      return;
    }
    const currentVersion = this.#options.currentVersion;
    if (currentVersion === undefined) {
      this.#notice = { text: "Updating is unavailable", tone: "warning" };
      this.#notify();
      return;
    }
    this.#updating = true;
    this.#notice = { text: "Checking for updates…", tone: "muted" };
    this.#notify();
    let result: RunUpdateResult;
    try {
      result = await this.#updateRunner({
        currentVersion,
        ...(this.#options.stateDir === undefined ? {} : { stateDir: this.#options.stateDir }),
        ...(this.#options.env === undefined ? {} : { env: this.#options.env }),
      });
    } catch {
      result = { status: "error", currentVersion, reason: "install_failed" };
    }
    this.#updating = false;
    if (this.#closed) return;
    switch (result.status) {
      case "updated":
        this.#updateAvailable = null;
        this.#notice = { text: `Updated to ${result.latestVersion} — restart nexora to use it`, tone: "success" };
        break;
      case "up-to-date":
        this.#updateAvailable = null;
        this.#notice = { text: `Nexora ${result.currentVersion} is already up to date`, tone: "muted" };
        break;
      case "error":
        this.#notice = { text: updateFailureText(result), tone: "danger" };
        break;
    }
    this.#notify();
  }

  /** True when a modal owns the keyboard, so focus mode must not start. */
  #modalOpen(view: TuiSessionView): boolean {
    return view.modelPicker !== null || view.picker !== null || view.approval !== null
      || view.help !== null || view.mcpPanel !== null || view.skillPicker !== null || view.commandPicker !== null
      || view.rulePanel !== null || view.permissionsPicker !== null;
  }

  /**
   * Runs `/name args` when `name` is a custom command.
   *
   * - `sent`: the expansion was submitted as an ordinary user message;
   * - `rejected`: the command exists but did not run (bad arguments, too large,
   *   file no longer safe, a Turn in flight); a notice says why and the caller
   *   keeps the input;
   * - `unknown`: not a custom command; the caller decides what that means.
   *
   * The expansion is plain text for the model. It changes no setting, grants no
   * permission and is not seen by the approval or sandbox logic (ADR-0049).
   */
  runCommand(text: string): "sent" | "rejected" | "unknown" {
    const runtime = this.#options.commands;
    if (this.#closed || runtime === undefined) return "unknown";
    const result = runtime.invoke(text);
    if (!result.ok) {
      if (result.code === "command_not_found") return "unknown";
      this.#options.logger?.warn("command.rejected", { code: result.code });
      this.#notice = { text: `Command not run: ${result.code}`, tone: "warning" };
      this.#notify();
      return "rejected";
    }
    if (this.#busy()) {
      this.#notice = { text: "A Turn is already running", tone: "warning" };
      this.#notify();
      return "rejected";
    }
    const { expanded } = result;
    // Counts and the source layer only: not the name, the arguments or the text.
    this.#options.logger?.info("command.invoked", {
      commandInvoked: true,
      commandSource: result.layer,
      expandedBytes: expanded.expandedBytes,
    });
    const extras = [
      expanded.emptyPlaceholders > 0 ? `${expanded.emptyPlaceholders} empty placeholder${expanded.emptyPlaceholders === 1 ? "" : "s"}` : "",
      expanded.unusedArguments > 0 ? `${expanded.unusedArguments} unused argument${expanded.unusedArguments === 1 ? "" : "s"}` : "",
    ].filter((entry) => entry.length > 0);
    const notice = [`/${result.name} expanded ${formatBytes(expanded.expandedBytes)}`, ...extras].join(" · ");
    void this.submit(expanded.text, { notice });
    return "sent";
  }

  /**
   * Attaches caller-named images for the next Turn. The whole set is re-read on
   * every call so the aggregate count and byte budget stay enforced.
   */
  attachImages(paths: readonly string[]): boolean {
    if (this.#closed) return false;
    if (this.#busy()) {
      this.#notice = { text: "Interrupt the Turn before attaching images", tone: "warning" };
      this.#notify();
      return false;
    }
    if (!this.#client.modelCapabilities.imageInput) {
      this.#notice = { text: "The selected model does not accept images", tone: "warning" };
      this.#notify();
      return false;
    }
    const next = [...this.#attachmentPaths, ...paths];
    try {
      // The whole set is validated and copied here, so a reader seam cannot
      // bypass the count, byte or structure limits enforced for attachments.
      const images = copyImageInputs(this.#readImages(next));
      this.#attachmentPaths = next;
      this.#attachments = images.map((image, index) => ({
        name: attachmentName(next[index] ?? "image"),
        content: image.content,
      }));
      this.#notice = null;
      this.#notify();
      return true;
    } catch (error) {
      this.#notice = { text: attachmentFailureNotice(error), tone: "danger" };
      this.#notify();
      return false;
    }
  }

  /**
   * Consumes pasted text when it is exclusively one or more existing-style
   * image paths (absolute, relative to cwd, quoted, or file:// URLs, one per
   * line), attaching them through the same bounded reader as `/attach`.
   * Returns true when the paste was handled (attached or refused with a
   * notice); false keeps the text on the composer's ordinary paste path.
   */
  pasteImagePaths(text: string): boolean {
    if (this.#closed) return false;
    const paths = parsePastedImagePaths(text);
    if (paths === null) return false;
    if (this.#busy()) {
      this.#notice = { text: "Interrupt the Turn before attaching images", tone: "warning" };
      this.#notify();
      return true;
    }
    if (!this.#client.modelCapabilities.imageInput) {
      this.#notice = { text: "The selected model does not accept images", tone: "warning" };
      this.#notify();
      return true;
    }
    const next = [...this.#attachmentPaths, ...paths];
    if (next.length + this.#clipboardImages.length > imageInputLimits.maxImages) {
      this.#notice = { text: "At most 4 images per Turn", tone: "warning" };
      this.#notify();
      return true;
    }
    try {
      const images = this.#readImages(next);
      this.#attachmentPaths = next;
      this.#attachments = images.map((image, index) => ({
        name: attachmentName(next[index] ?? "image"),
        content: image.content,
      }));
      this.#notice = { text: `Attached ${paths.length} image${paths.length === 1 ? "" : "s"}`, tone: "success" };
    } catch (error) {
      this.#notice = { text: attachmentFailureNotice(error), tone: "danger" };
    }
    this.#notify();
    return true;
  }

  detachImages(): void {
    if (this.#closed) return;
    this.#attachmentPaths = [];
    this.#attachments = [];
    this.#clipboardImages = [];
    this.#notice = null;
    this.#notify();
  }

  /**
   * Reconciles clipboard images with the `[Image #N]` placeholders currently in
   * the composer: images whose placeholder disappeared are dropped, the survivors
   * keep their order and are renumbered `1..k`. Returns the old-to-new number map
   * for placeholders that need rewriting in the composer (empty when unchanged).
   */
  syncImagePlaceholders(active: readonly number[]): ReadonlyMap<number, number> {
    if (this.#closed) return new Map();
    const current = this.#clipboardImages;
    if (current.length === 0) return new Map();
    const keep = new Set(active);
    const kept: { readonly old: number; readonly content: Uint8Array }[] = [];
    current.forEach((image, index) => {
      const old = index + 1;
      if (keep.has(old)) kept.push({ old, content: image.content });
    });
    if (kept.length === current.length) return new Map();
    const renumber = new Map<number, number>();
    this.#clipboardImages = kept.map((image, index) => {
      const next = index + 1;
      if (image.old !== next) renumber.set(image.old, next);
      return { name: `[Image #${next}]`, content: image.content };
    });
    this.#notify();
    return renumber;
  }

  /**
   * Reads an image off the OS clipboard and attaches it for the next Turn. The
   * bytes go through the same validation as `/attach`, and the attachment shows
   * as `[Image #N]` instead of a file name. Resolves to the inserted composer
   * placeholder on success, or null when nothing was attached. A clipboard with
   * no image, or a missing platform command, is a notice rather than an error.
   */
  async pasteImage(): Promise<string | null> {
    if (this.#closed) return null;
    if (this.#busy()) {
      this.#notice = { text: "Interrupt the Turn before attaching images", tone: "warning" };
      this.#notify();
      return null;
    }
    if (!this.#client.modelCapabilities.imageInput) {
      this.#notice = { text: "The selected model does not accept images", tone: "warning" };
      this.#notify();
      return null;
    }
    if (this.#attachments.length + this.#clipboardImages.length >= imageInputLimits.maxImages) {
      this.#notice = { text: "At most 4 images per Turn", tone: "warning" };
      this.#notify();
      return null;
    }
    let outcome: ClipboardImageOutcome;
    try {
      outcome = await this.#readClipboardImage();
    } catch {
      outcome = { status: "failed" };
    }
    if (this.#closed) return null;
    switch (outcome.status) {
      case "ok": {
        try {
          copyImageInputs([
            ...this.#attachments.map((image) => ({ content: image.content })),
            ...this.#clipboardImages.map((image) => ({ content: image.content })),
            { content: outcome.content },
          ]);
        } catch (error) {
          this.#notice = { text: attachmentFailureNotice(error), tone: "danger" };
          this.#notify();
          return null;
        }
        const placeholder = `[Image #${this.#clipboardImages.length + 1}]`;
        this.#clipboardImages = [...this.#clipboardImages, {
          name: placeholder,
          content: outcome.content,
        }];
        this.#notice = null;
        this.#notify();
        return placeholder;
      }
      case "no_image":
        this.#notice = { text: "No image on the clipboard", tone: "warning" };
        break;
      case "no_command":
        this.#notice = { text: `Install ${outcome.program} to paste images from the clipboard`, tone: "warning" };
        break;
      case "unsupported_platform":
        this.#notice = { text: "Clipboard image paste is not supported on this platform", tone: "warning" };
        break;
      case "failed":
        this.#notice = { text: "Clipboard could not be read", tone: "danger" };
        break;
    }
    this.#notify();
    return null;
  }

  approve(): boolean {
    return this.#options.approval?.respond("approved") ?? false;
  }

  deny(): boolean {
    return this.#options.approval?.respond("denied") ?? false;
  }

  /**
   * Flips the runtime approval bypass (Shift+Tab). When on, approval requests
   * auto-approve instead of queuing a confirmation card; the permission profile
   * is fixed at startup and is not changed here. Returns the new state, or
   * false when the surface has no bypass switch.
   */
  toggleBypass(): boolean {
    if (this.#closed) return false;
    const bypass = this.#options.bypass;
    if (!bypass) return false;
    const enabled = bypass.toggle();
    this.#notice = enabled
      ? { text: "bypass ON — approvals auto-approved", tone: "danger" }
      : { text: "bypass OFF — approvals require confirmation", tone: "muted" };
    this.#notify();
    return enabled;
  }

  /** The model the next Turn will use; falls back to the opened model. */
  get model(): { readonly provider: string; readonly id: string } {
    return this.#modelSelection ?? this.#options.models?.current ?? {
      provider: this.#client.modelProvider,
      id: this.#client.modelName,
    };
  }

  /** Opens the model picker; unavailable when no provider catalog was supplied. */
  openModelPicker(): boolean {
    const models = this.#options.models;
    if (!models || models.options.length === 0) {
      this.#notice = { text: "No other models are configured", tone: "warning" };
      this.#notify();
      return false;
    }
    const current = this.model;
    const index = Math.max(0, models.options.findIndex(
      (option) => option.provider === current.provider && option.id === current.id,
    ));
    this.#modelPicker = { items: models.options, index };
    this.#notice = null;
    this.#notify();
    return true;
  }

  moveModelPicker(delta: number): boolean {
    const picker = this.#modelPicker;
    if (!picker || picker.items.length === 0) return false;
    const index = Math.min(Math.max(picker.index + delta, 0), picker.items.length - 1);
    this.#modelPicker = { items: picker.items, index };
    this.#notify();
    return true;
  }

  closeModelPicker(): void {
    if (!this.#modelPicker) return;
    this.#modelPicker = null;
    this.#notify();
  }

  /** Builds the switch notice; a persistence failure keeps the switch and warns. */
  #modelSwitchNotice(selection: { readonly provider: string; readonly id: string }): TuiNotice {
    const base = `Success: model ${selection.provider} / ${selection.id}`;
    const persist = this.#options.persistModel;
    if (!persist) return { text: base, tone: "success" };
    try {
      const result = persist({ provider: selection.provider, id: selection.id });
      if (result.ok) return { text: base, tone: "success" };
      return { text: `${base} (not saved: ${normalizeModelPersistCode(result.code)})`, tone: "warning" };
    } catch {
      return { text: `${base} (not saved: model_persist_failed)`, tone: "warning" };
    }
  }

  /**
   * Confirms the highlighted row. The switch applies to the next Turn; the
   * running Turn is never changed mid-flight.
   */
  confirmModelPicker(): boolean {
    const picker = this.#modelPicker;
    const item = picker?.items[picker.index];
    if (!item) return false;
    if (!item.available) {
      this.#notice = { text: `${item.provider} has no credential configured`, tone: "danger" };
      this.#notify();
      return false;
    }
    const selection = { provider: item.provider, id: item.id };
    this.#modelSelection = selection;
    this.#modelPicker = null;
    this.#notice = this.#modelSwitchNotice(selection);
    this.#notify();
    return true;
  }

  /** Shows a one-line notice in the footer area. */
  notify(message: string, tone: TuiNoticeTone = "warning"): void {
    if (this.#closed) return;
    this.#notice = { text: message, tone };
    this.#notify();
  }

  /**
   * Copies selected transcript text to the clipboard and reports the outcome
   * through the existing notice line. Empty selections are ignored without
   * touching the clipboard. Returns the adapter outcome, or null when skipped.
   */
  async copyText(text: string): Promise<ClipboardWriteOutcome | null> {
    if (this.#closed || text.length === 0) return null;
    let outcome: ClipboardWriteOutcome;
    try {
      outcome = await this.#writeClipboard(text);
    } catch {
      outcome = { status: "failed" };
    }
    if (this.#closed) return outcome;
    switch (outcome.status) {
      case "ok":
        this.#notice = { text: "Copied to clipboard", tone: "success" };
        break;
      case "no_command":
        this.#notice = { text: `Install ${outcome.program} to copy to the clipboard`, tone: "warning" };
        break;
      case "unsupported_platform":
        this.#notice = { text: "Clipboard copy is not supported on this platform", tone: "warning" };
        break;
      case "failed":
        this.#notice = { text: "Clipboard could not be written", tone: "danger" };
        break;
    }
    this.#notify();
    return outcome;
  }

  /**
   * `/model`, `/model <id>`, `/model @provider <id>` and `/provider`. The first
   * word must be exactly `/model` or `/provider`; `/modelfoo` is some other
   * command. Returns false when the text is not a model command, so the caller
   * can treat it as something else.
   */
  applyModelCommand(text: string): boolean {
    const trimmed = text.trim();
    const word = /^\S+/u.exec(trimmed)?.[0];
    if (word !== "/model" && word !== "/provider") return false;
    if (trimmed === "/model") {
      this.openModelPicker();
      return true;
    }
    if (word === "/provider") {
      if (trimmed !== "/provider") {
        this.#notice = { text: "Usage: /provider", tone: "warning" };
        this.#notify();
        return true;
      }
      this.#notice = {
        text: (this.#options.models?.options ?? [])
          .map((option) => `${option.provider} (${option.kind})`)
          .join(", ") || "No providers configured",
        tone: "muted",
      };
      this.#notify();
      return true;
    }
    const argument = trimmed.slice("/model ".length).trim();
    if (argument.length === 0) return false;
    const [providerPart, idPart] = argument.startsWith("@")
      ? [argument.slice(1).split(/\s+/u)[0] ?? "", argument.slice(1).split(/\s+/u)[1] ?? ""]
      : [this.model.provider, argument];
    if (providerPart.length === 0 || idPart.length === 0) {
      this.#notice = { text: "Usage: /model <id> or /model @provider <id>", tone: "warning" };
      this.#notify();
      return true;
    }
    const options = this.#options.models?.options ?? [];
    const known = options.find((option) => option.provider === providerPart && option.id === idPart);
    if (options.length > 0 && known === undefined) {
      this.#notice = { text: `Unknown model: ${providerPart} / ${idPart}`, tone: "warning" };
      this.#notify();
      return true;
    }
    if (known !== undefined && !known.available) {
      this.#notice = { text: `${providerPart} has no credential configured`, tone: "danger" };
      this.#notify();
      return true;
    }
    const selection = { provider: providerPart, id: idPart };
    this.#modelSelection = selection;
    this.#notice = this.#modelSwitchNotice(selection);
    this.#notify();
    return true;
  }

  /** Loads the resume picker rows; refuses while a Turn is running. */
  async openPicker(): Promise<void> {
    if (this.#closed) return;
    if (this.#busy()) {
      this.#notice = { text: "Interrupt the Turn before resuming another Thread", tone: "warning" };
      this.#notify();
      return;
    }
    const catalog = this.#options.catalog;
    if (!catalog) {
      this.#notice = { text: "Thread listing is unavailable", tone: "warning" };
      this.#notify();
      return;
    }
    try {
      const items = await catalog.list();
      this.#picker = { items, index: 0 };
      this.#notice = items.length === 0 ? { text: "No Threads to resume", tone: "muted" } : null;
    } catch {
      this.#notice = { text: "Thread listing failed", tone: "danger" };
    }
    this.#notify();
  }

  movePicker(delta: number): boolean {
    const picker = this.#picker;
    if (!picker || picker.items.length === 0) return false;
    const index = Math.min(Math.max(picker.index + delta, 0), picker.items.length - 1);
    this.#picker = { items: picker.items, index };
    this.#notify();
    return true;
  }

  closePicker(): void {
    if (!this.#picker) return;
    this.#picker = null;
    this.#notify();
  }

  async confirmPicker(): Promise<boolean> {
    const picker = this.#picker;
    const item = picker?.items[picker.index];
    if (!item) return false;
    return this.resume(item.threadId);
  }

  /** Switches the session to another Thread without losing the surface. */
  async resume(threadId: ThreadId): Promise<boolean> {
    if (this.#closed) return false;
    const openThread = this.#options.openThread;
    if (!openThread) {
      this.#notice = { text: "Resuming is unavailable", tone: "warning" };
      this.#notify();
      return false;
    }
    if (this.#busy()) {
      this.#notice = { text: "Interrupt the Turn before resuming another Thread", tone: "warning" };
      this.#notify();
      return false;
    }
    if (threadId === this.#client.threadId) {
      this.#picker = null;
      this.#notice = null;
      this.#notify();
      return true;
    }
    let next: AgentClient;
    try {
      next = await openThread(brandedThreadId(threadId));
    } catch {
      this.#notice = { text: "Could not open that Thread", tone: "danger" };
      this.#notify();
      return false;
    }
    await this.#detachTransport();
    this.#client = next;
    this.#transport = new InProcessTransport(next);
    this.#bindTransport();
    this.#picker = null;
    this.#notice = null;
    // Browse mode and fold state are per-thread session memory: a switched
    // Thread starts fresh, exactly as a restart would.
    this.#toolFocusActive = false;
    this.#focusedToolId = null;
    this.#expandedTools.clear();
    this.#scrollOffset = 0;
    this.resetHistoryNavigation();
    this.#notify();
    return true;
  }

  async interrupt(): Promise<void> {
    if (this.#closed) return;
    try {
      await this.#transport.interrupt();
    } catch {
      this.#notice = { text: "Interrupt could not be delivered", tone: "danger" };
    } finally {
      this.#notify();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#deltaScheduler.cancel();
    this.#listeners.clear();
    this.#deltaUnsubscribe?.();
    this.#deltaUnsubscribe = null;
    this.#approvalUnsubscribe?.();
    this.#approvalUnsubscribe = null;
    this.#options.approval?.cancel("tui_closed");
    this.#picker = null;
    await this.#detachTransport();
  }

  #bindTransport(): void {
    this.#deltaUnsubscribe = this.#transport.onDelta((delta) => this.#applyDelta(delta));
    this.#pump = this.#consume();
  }

  async #detachTransport(): Promise<void> {
    this.#deltaUnsubscribe?.();
    this.#deltaUnsubscribe = null;
    await this.#transport.close();
    await this.#pump?.catch(() => undefined);
    this.#pump = null;
    this.#partials.clear();
  }

  async #consume(): Promise<void> {
    for await (const item of this.#transport.events()) {
      if (item.kind === "fault") {
        this.#notice = { text: "Event stream faulted; transcript may be stale until the next Turn", tone: "danger" };
      } else {
        this.#prunePartials(item.event);
      }
      this.#notify();
    }
  }

  #applyDelta(delta: AgentStreamDelta): void {
    const key = `${delta.turnId}|${delta.stepId}|${delta.providerItemId}`;
    const existing = this.#partials.get(key);
    if (!existing && this.#partials.size >= maxPartials) {
      const oldest = this.#partials.keys().next().value;
      if (oldest !== undefined) this.#partials.delete(oldest);
    }
    const text = capPartialText(`${existing?.text ?? ""}${delta.delta}`, maxPartialChars);
    this.#partials.set(key, {
      turnId: delta.turnId,
      kind: delta.kind,
      text,
    });
    this.#scheduleNotify();
  }

  /**
   * Durable items win over stream text: drop the partial as soon as the
   * committed counterpart (or the Turn terminal) is observed.
   */
  #prunePartials(event: PublicDraftEvent): void {
    if (event.type === "model_item" && event.textHash !== undefined) {
      const kind = event.itemType === "agentMessage" ? "text" : event.itemType === "reasoningSummary" ? "reasoning" : null;
      if (!kind) return;
      this.#dropPartials((partial, key) => partial.turnId === event.turnId && partial.kind === kind && key.startsWith(`${event.turnId}|`));
      return;
    }
    if (event.type === "turn" && (event.status === "turn.completed" || event.status === "turn.failed" || event.status === "turn.interrupted" || event.status === "turn.recoverable")) {
      this.#dropPartials((partial) => partial.turnId === event.turnId);
    }
  }

  #dropPartials(predicate: (partial: PartialEntry, key: string) => boolean): void {
    for (const [key, partial] of this.#partials) {
      if (predicate(partial, key)) this.#partials.delete(key);
    }
  }

  #partialEntries(): readonly TuiEntry[] {
    const entries: TuiEntry[] = [];
    for (const [key, partial] of this.#partials) {
      if (partial.text.length === 0) continue;
      const kind = partial.kind === "text" ? "agent" : "reasoning";
      entries.push({ id: `pending:${key}`, kind, title: kind, text: partial.text, pending: true });
    }
    return entries;
  }

  /**
   * Durable observations repaint immediately: a terminal frame must never wait
   * for the next delta interval.
   */
  #notify(): void {
    if (this.#closed) return;
    this.#flushPending = false;
    this.#deltaScheduler.cancel();
    this.#emit();
  }

  /** At most one repaint per interval while tokens stream. */
  #scheduleNotify(): void {
    if (this.#closed || this.#flushPending) return;
    this.#flushPending = true;
    this.#deltaScheduler.schedule(() => {
      this.#flushPending = false;
      this.#emit();
    });
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch {
        // Render observers are advisory.
      }
    }
  }
}
