export declare const RELEASE_VERSION_ALREADY_PUBLISHED: "release_version_already_published";
export declare const RELEASE_REGISTRY_CHECK_FAILED: "release_registry_check_failed";

export interface ReleaseManifest {
  name: string;
  version: string;
  repository?: {
    type?: string;
    url?: string;
    directory?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface ReleaseFetchInit {
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export type ReleaseFetch = (url: string, init?: ReleaseFetchInit) => Promise<{ readonly status: number }>;

export declare function loadPackageManifest(): ReleaseManifest;

export declare function validateReleaseRequest(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  manifest?: ReleaseManifest;
}): ReleaseManifest;

export declare function assertVersionNotPublished(options: {
  name: string;
  version: string;
  fetchImpl?: ReleaseFetch;
}): Promise<void>;

export declare function runReleaseRequestCheck(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  manifest?: ReleaseManifest;
  fetchImpl?: ReleaseFetch;
  log?: (message: string) => void;
}): Promise<ReleaseManifest>;
