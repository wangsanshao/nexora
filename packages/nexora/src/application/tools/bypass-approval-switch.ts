import { createAutoApproveResolver } from "./auto-approve-resolver.js";
import type { ApprovalResolver, ApprovalResolverInput, ApprovalResolverResult } from "./approval-resolver.js";

/**
 * Runtime switch between an interactive approval resolver and auto-approve.
 *
 * The `--dangerously-bypass-approvals` flag is a startup decision: it replaces
 * the interactive resolver and forces the policy profile. The TUI needs the
 * same effect toggled at runtime (Shift+Tab), but the permission profile is
 * fixed when the `PolicyEngine` is assembled, so the toggle only flips the
 * approval layer. Surfaces that use this switch assemble with the
 * `dangerous-host-access` / `on-risk` policy so risky tools always reach the
 * resolver; when the switch is off they queue for confirmation, when on they
 * are auto-approved through the exact `createAutoApproveResolver` path.
 */
export class BypassApprovalSwitch {
  #bypass: boolean;
  readonly #interactive: ApprovalResolver;
  readonly #auto: ApprovalResolver;

  /** Stable resolver handed to the client; delegates on every request. */
  readonly resolver: ApprovalResolver;

  constructor(interactive: ApprovalResolver, options: { readonly initial?: boolean } = {}) {
    this.#interactive = interactive;
    this.#auto = createAutoApproveResolver();
    this.#bypass = options.initial === true;
    this.resolver = {
      resolve: (input: ApprovalResolverInput): Promise<ApprovalResolverResult> =>
        this.#bypass ? this.#auto.resolve(input) : this.#interactive.resolve(input),
    };
  }

  get bypass(): boolean {
    return this.#bypass;
  }

  /** Flips the switch; returns the new state (true = auto-approve). */
  toggle(): boolean {
    return this.set(!this.#bypass);
  }

  /** Sets the switch to `enabled`; returns the new state (true = auto-approve). */
  set(enabled: boolean): boolean {
    this.#bypass = enabled;
    return this.#bypass;
  }
}
