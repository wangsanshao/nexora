function timestampOf(value: Date | string, parameterName: string): number {
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(value);

  if (!Number.isFinite(timestamp)) {
    throw new RangeError(`${parameterName} must be a valid Date or date string`);
  }

  return timestamp;
}

export class FakeClock {
  #timestamp: number;

  constructor(initial: Date | string) {
    this.#timestamp = timestampOf(initial, "initial");
  }

  now(): Date {
    return new Date(this.#timestamp);
  }

  advanceBy(milliseconds: number): void {
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
      throw new RangeError("milliseconds must be a non-negative safe integer");
    }

    const nextTimestamp = this.#timestamp + milliseconds;
    if (!Number.isSafeInteger(nextTimestamp) || !Number.isFinite(new Date(nextTimestamp).getTime())) {
      throw new RangeError("advancing the clock would produce an invalid time");
    }

    this.#timestamp = nextTimestamp;
  }

  set(value: Date | string): void {
    const timestamp = timestampOf(value, "value");
    if (timestamp < this.#timestamp) {
      throw new RangeError("the clock cannot move backward");
    }

    this.#timestamp = timestamp;
  }
}
