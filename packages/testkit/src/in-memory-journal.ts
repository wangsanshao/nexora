export class InMemoryJournal<T extends { recordSequence: number }> {
  readonly #records: T[] = [];

  append(record: T): void {
    const snapshot = structuredClone(record);
    const { recordSequence } = snapshot;
    if (!Number.isSafeInteger(recordSequence)) {
      throw new RangeError("recordSequence must be a safe integer");
    }

    const expectedSequence = this.#records.length + 1;
    if (recordSequence !== expectedSequence) {
      throw new RangeError(
        `recordSequence must be ${expectedSequence}; received ${recordSequence}`,
      );
    }

    this.#records.push(snapshot);
  }

  readAll(): readonly T[] {
    return Object.freeze(this.#records.map((record) => structuredClone(record)));
  }
}
