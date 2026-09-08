const MAX_SAFE_INDEX = BigInt(Number.MAX_SAFE_INTEGER);

export class DeterministicIdSource {
  readonly #namespace: string;
  #nextIndex: bigint;

  constructor(namespace: string, startingIndex: number) {
    if (typeof namespace !== "string" || namespace.trim().length === 0) {
      throw new TypeError("namespace must be a non-empty string");
    }
    if (!Number.isSafeInteger(startingIndex) || startingIndex < 0) {
      throw new RangeError("startingIndex must be a non-negative safe integer");
    }

    this.#namespace = namespace;
    this.#nextIndex = BigInt(startingIndex);
  }

  next(): string {
    if (this.#nextIndex > MAX_SAFE_INDEX) {
      throw new RangeError("deterministic ID index exceeds Number.MAX_SAFE_INTEGER");
    }

    const id = `${this.#namespace}-${this.#nextIndex}`;
    this.#nextIndex += 1n;
    return id;
  }
}
