import { describe, expect, it } from "vitest";

import { audiencePolicies, projectLogRecord } from "../../../src/application/observability/log-policy.js";

const record = {
  event: "model.request.completed",
  invocationId: "inv-1",
  threadId: "thread-1",
  turnId: "turn-1",
  stepId: "step-1",
  callId: "call-1",
  provider: "openai",
  model: "gpt-fixture",
  durationMs: 120,
  inputTokens: 10,
  freeFormDetail: "not allowed for external audiences",
  error: { name: "Error", code: "model_http" },
};

describe("log audience policy", () => {
  it("keeps identifiers and redacted fields for the local log", () => {
    const projected = projectLogRecord(record, "local-log", "debug");
    expect(projected).toMatchObject(record);
  });

  it("drops identifiers and free-form fields from telemetry attributes", () => {
    const projected = projectLogRecord(record, "otel", "info");
    expect(projected).toEqual({
      event: "model.request.completed",
      level: "info",
      provider: "openai",
      model: "gpt-fixture",
      durationMs: 120,
      inputTokens: 10,
      errorCode: "model_http",
    });
    expect(projected).not.toHaveProperty("threadId");
    expect(projected).not.toHaveProperty("freeFormDetail");
    expect(projectLogRecord(record, "otel", "debug")).toBeNull();
  });

  it("keeps only the invocation id and stable codes for a doctor bundle", () => {
    const projected = projectLogRecord(record, "doctor-bundle", "warn");
    expect(projected).toEqual({
      event: "model.request.completed",
      level: "warn",
      invocationId: "inv-1",
      provider: "openai",
      model: "gpt-fixture",
      durationMs: 120,
      inputTokens: 10,
      errorCode: "model_http",
    });
    expect(projectLogRecord(record, "doctor-bundle", "info")).toBeNull();
  });

  it("declares a threshold for every audience", () => {
    expect(Object.keys(audiencePolicies).sort()).toEqual(["doctor-bundle", "local-log", "otel"]);
    for (const policy of Object.values(audiencePolicies)) {
      expect(policy.fields === "all" || policy.fields.every((key) => typeof key === "string")).toBe(true);
    }
  });
});
