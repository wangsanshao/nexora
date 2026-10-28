export interface ProcessExecRequest {
  readonly program: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly output: {
    readonly maxStdoutBytes: number;
    readonly maxStderrBytes: number;
    readonly maxCaptureBytes?: number;
  };
  readonly signal: AbortSignal;
}

export interface ProcessExecTruncation {
  readonly stdout: boolean;
  readonly stderr: boolean;
}

export type ProcessExecTerminationReason = "cancelled" | "timeout" | "root_exit" | "adapter_failure";
export type ProcessExecTerminationMethod = "posix_process_group" | "windows_taskkill";
export type ProcessExecTerminationProbe =
  | "probe_failed"
  | "process_group_gone"
  | "process_group_still_alive"
  | "taskkill_best_effort";

export interface ProcessExecTermination {
  readonly reason: ProcessExecTerminationReason;
  readonly method: ProcessExecTerminationMethod;
  readonly rootPid: number | null;
  readonly confirmed: boolean;
  readonly probe: ProcessExecTerminationProbe;
  readonly error?: { readonly code: string; readonly message: string };
}

export type ProcessExecUncertainReasonCode =
  | "cancelled_process_tree_unconfirmed"
  | "descendant_process_survived"
  | "process_tree_probe_unknown"
  | "timeout_process_tree_unconfirmed"
  | "process_adapter_failed";

interface ProcessExecBaseResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: ProcessExecTruncation;
  readonly durationMs: number;
  readonly previewMode?: "head_tail";
  readonly capture?: {
    readonly stdout: Uint8Array;
    readonly stderr: Uint8Array;
    readonly complete: ProcessExecTruncation;
  };
}

export type ProcessExecResult =
  | (ProcessExecBaseResult & {
      readonly status: "completed";
      readonly exitCode: number | null;
      readonly signal: string | null;
    })
  | (ProcessExecBaseResult & {
      readonly status: "failed_to_start";
      readonly error: { readonly code: string; readonly message: string };
    })
  | (ProcessExecBaseResult & {
      readonly status: "cancelled";
      readonly reason: "cancelled" | "timeout";
      readonly confirmed: true;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly termination: ProcessExecTermination & { readonly confirmed: true };
    })
  | (ProcessExecBaseResult & {
      readonly status: "uncertain";
      readonly reasonCode: ProcessExecUncertainReasonCode;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly termination?: ProcessExecTermination;
    });

export interface ProcessExecBackend {
  readonly backend: { readonly kind: "process"; readonly revision: string };
  execute(request: ProcessExecRequest): Promise<ProcessExecResult>;
}
