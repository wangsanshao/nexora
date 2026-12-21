import type { ConfigLayer } from "./resolver.js";
import { ConfigError, isProfileName, parseConfigPatch, type ConfigPatch, type ConfigProfileBody } from "./schema.js";

/**
 * Profile expansion (ADR-0046).
 *
 * A profile is a pre-merge inside the layer that defines it, not a layer of its
 * own. `planConfigSteps` turns the layer patches into an ordered list of steps;
 * the resolver runs every step through the same per-layer pipeline, so a
 * profile can not bypass a rule the layer's own values are subject to.
 */

/** Who chose the profile; the highest-priority source wins. */
export type ProfileSource = "cli" | "environment" | "user";

export interface SelectedProfile {
  readonly name: string;
  readonly source: ProfileSource;
  /** The layers whose `profiles` table defined the name and were therefore expanded. */
  readonly layers: readonly ("user" | "project")[];
}

export interface ConfigStep {
  readonly layer: ConfigLayer;
  /** Set when the patch is the body of `profiles.<profile>` rather than the layer's own values. */
  readonly profile?: string;
  /** Layer patch without `profile` / `profiles`, or a profile body. */
  readonly patch: ConfigPatch;
  /**
   * An unselected project profile is still checked against the project-layer
   * rules (so a violation does not wait for someone to select it) but is never
   * merged.
   */
  readonly validateOnly?: boolean;
}

export interface ConfigPlan {
  readonly steps: readonly ConfigStep[];
  readonly profile?: SelectedProfile;
}

export interface ProfilePlanInput {
  readonly user?: ConfigPatch;
  readonly project?: ConfigPatch;
  readonly environment?: ConfigPatch;
  readonly cli?: ConfigPatch;
  readonly turn?: ConfigPatch;
  /** The CLI's `--profile` / `-c profile=...`; wins over every `profile` key in a patch. */
  readonly profileOverride?: string;
}

const layerOrder = ["user", "project", "environment", "cli", "turn"] as const;

/**
 * Keys a profile may never carry, in any layer. Where requests go (`providers`),
 * what processes start (`mcp`, `mcp_servers`) and where state lives (`stateDir`)
 * are properties of the installation, not of a named working style; consent is a
 * per-invocation acknowledgement and must not hide behind a name. A profile can
 * still *select* a provider the user layer defined.
 */
const profileForbiddenKeys: readonly string[] = [
  "stateDir", "providers", "mcp", "mcp_servers", "allowModelNetwork", "allowMcpNetwork", "allowWebSearch", "network_access",
  // Which directories are read as commands belongs to the installation, like stateDir.
  "commands",
];

export function planConfigSteps(input: ProfilePlanInput): ConfigPlan {
  const patches: Partial<Record<(typeof layerOrder)[number], ConfigPatch>> = {};
  for (const layer of layerOrder) {
    const value = input[layer];
    if (value !== undefined) patches[layer] = parseConfigPatch(value);
  }

  for (const layer of layerOrder) {
    const patch = patches[layer];
    if (patch === undefined) continue;
    // Definitions live where a document lives; a patch from the command line or
    // a Turn is not a profile store.
    if (patch.profiles !== undefined && layer !== "user" && layer !== "project") {
      throw new ConfigError("CONFIG_POLICY_VIOLATION");
    }
    // Choosing which profile runs is an operator act; a project may define
    // profiles but not select one (it could otherwise activate a looser
    // user-layer profile, which the project-layer comparison never sees).
    if (patch.profile !== undefined && (layer === "project" || layer === "turn")) {
      throw new ConfigError("CONFIG_POLICY_VIOLATION");
    }
    for (const body of Object.values(patch.profiles ?? {})) assertProfileBody(body);
  }

  const selection = selectProfile(input, patches);
  const defining = (["user", "project"] as const).filter((layer) => {
    const profiles = patches[layer]?.profiles;
    return selection !== undefined && profiles !== undefined && Object.hasOwn(profiles, selection.name);
  });
  // A name nobody defines must not silently fall back to the base values.
  if (selection !== undefined && defining.length === 0) throw new ConfigError();

  const steps: ConfigStep[] = [];
  for (const layer of layerOrder) {
    const patch = patches[layer];
    if (patch === undefined) continue;
    steps.push({ layer, patch: withoutProfileKeys(patch) });
    const profiles = patch.profiles;
    if (profiles === undefined) continue;
    for (const name of Object.keys(profiles)) {
      const body = profiles[name] as ConfigPatch;
      if (selection?.name === name) steps.push({ layer, profile: name, patch: body });
      else if (layer === "project") steps.push({ layer, profile: name, patch: body, validateOnly: true });
    }
  }
  return {
    steps,
    ...(selection === undefined ? {} : { profile: { ...selection, layers: defining } }),
  };
}

function selectProfile(
  input: ProfilePlanInput,
  patches: Partial<Record<(typeof layerOrder)[number], ConfigPatch>>,
): { readonly name: string; readonly source: ProfileSource } | undefined {
  if (input.profileOverride !== undefined) {
    if (!isProfileName(input.profileOverride)) throw new ConfigError();
    return { name: input.profileOverride, source: "cli" };
  }
  for (const source of ["cli", "environment", "user"] as const) {
    const name = patches[source]?.profile;
    if (name !== undefined) return { name, source };
  }
  return undefined;
}

function assertProfileBody(body: ConfigProfileBody): void {
  for (const key of Object.keys(body)) {
    if (profileForbiddenKeys.includes(key)) throw new ConfigError("CONFIG_POLICY_VIOLATION");
  }
}

function withoutProfileKeys(patch: ConfigPatch): ConfigPatch {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (key !== "profile" && key !== "profiles") output[key] = value;
  }
  return output as ConfigPatch;
}
