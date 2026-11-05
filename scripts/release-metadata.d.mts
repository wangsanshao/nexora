export declare function packagePurl(pkg: { readonly name: string; readonly version: string }): string;
export declare function dependencyPurl(name: string, version: string): string;

export declare const runtimeDependencies: Readonly<Record<string, string>>;

export declare const allowedDependencyLicenses: readonly string[];

export declare function assertDependencyLicenses(
  packages: readonly {
    readonly name: string;
    readonly version: string;
    readonly license?: string | { readonly type?: string };
  }[],
  allowed?: readonly string[],
): number;

export declare function assertPackageMetadata(
  pkg: Record<string, unknown>,
  options?: { readonly release?: boolean; readonly readmePresent?: boolean; readonly allowedDependencies?: Readonly<Record<string, string>> },
): Record<string, unknown>;

export declare function assertTarballFiles(
  files: readonly string[],
  options?: { readonly readmePresent?: boolean },
): readonly string[];

export interface ReleaseSbom {
  readonly bomFormat: "CycloneDX";
  readonly specVersion: "1.5";
  readonly version: 1;
  readonly metadata: {
    readonly timestamp: string;
    readonly tools: readonly { readonly vendor: string; readonly name: string; readonly version: string }[];
    readonly component: {
      readonly type: "library";
      readonly "bom-ref": string;
      readonly name: string;
      readonly version: string;
      readonly purl: string;
      readonly licenses: readonly { readonly license: { readonly id: string } }[];
      readonly hashes?: readonly { readonly alg: "SHA-256"; readonly content: string }[];
    };
  };
  readonly components: readonly {
    readonly type: "library";
    readonly "bom-ref": string;
    readonly name: string;
    readonly version: string;
    readonly purl: string;
  }[];
}

export declare function buildSbom(
  pkg: Record<string, unknown>,
  options?: { readonly timestamp?: string; readonly tarballSha256?: string },
): ReleaseSbom;
