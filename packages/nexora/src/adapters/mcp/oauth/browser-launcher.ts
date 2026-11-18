/**
 * Opens an authorization URL in the user's default browser (`mcp login --open`).
 *
 * The URL is handed to the platform opener as one element of an argument array;
 * no shell is involved (on Windows too: `rundll32`, not `cmd`) and no command
 * line is assembled from strings. Starting
 * the browser is best effort: a missing opener or a refused URL is silent here
 * because the login command always prints the URL as well.
 */

import { spawn as nodeSpawn } from "node:child_process";

export type BrowserLauncher = (url: string) => void | Promise<void>;

export interface BrowserChild {
  once(event: "error", listener: () => void): unknown;
  unref(): void;
}

export type BrowserSpawn = (
  command: string,
  args: readonly string[],
  options: { readonly stdio: "ignore"; readonly detached: true; readonly windowsHide: true },
) => BrowserChild;

export interface BrowserCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * The opener for `platform`, or undefined when the URL is not a plain
 * http(s) URL, or contains whitespace, control characters or a quote.
 */
export function browserCommand(url: string, platform: NodeJS.Platform): BrowserCommand | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  const href = parsed.href;
  // A serialized URL has no whitespace or control characters; refuse anything that does.
  if (/[\s\x00-\x1f\x7f"]/.test(href)) return undefined;
  if (platform === "darwin") return { command: "open", args: [href] };
  if (platform === "win32") {
    // Not `cmd /c start`: cmd expands `%VAR%` inside the URL (the URL comes from
    // authorization server metadata, so it is untrusted) and no escaping set is
    // known to be complete. rundll32 is a plain executable: Node starts it with
    // CreateProcess, no shell parses the argument, and the URL stays literal.
    return { command: "rundll32", args: ["url.dll,FileProtocolHandler", href] };
  }
  return { command: "xdg-open", args: [href] };
}

export interface SystemBrowserLauncherDeps {
  readonly platform?: NodeJS.Platform;
  readonly spawn?: BrowserSpawn;
}

export function createSystemBrowserLauncher(deps: SystemBrowserLauncherDeps = {}): BrowserLauncher {
  const platform = deps.platform ?? process.platform;
  const spawn: BrowserSpawn = deps.spawn ?? ((command, args, options) => nodeSpawn(command, [...args], options));
  return (url) => {
    const opener = browserCommand(url, platform);
    if (opener === undefined) return;
    try {
      const child = spawn(opener.command, opener.args, { stdio: "ignore", detached: true, windowsHide: true });
      child.once("error", () => undefined);
      child.unref();
    } catch {
      // Not fatal: the URL has been printed.
    }
  };
}
