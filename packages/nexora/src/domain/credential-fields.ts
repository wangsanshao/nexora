import type { JsonValue } from "./json-value.js";

const credentialFieldNames = new Set(["authorization", "cookie", "credential", "secret"]);
const credentialFieldSuffixes = [
  "accesskeyid", "accesstoken", "authorization", "apikey", "apisecret", "apitoken",
  "authtoken", "bearertoken", "clientsecret", "cookie", "idtoken", "oauthtoken",
  "password", "privatekey", "refreshtoken", "secretaccesskey", "secretkey", "sessiontoken", "token",
];

export function isCredentialFieldName(key: string): boolean {
  const normalized = key.replaceAll(/[^a-zA-Z0-9]/g, "").toLowerCase();
  return credentialFieldNames.has(normalized) || credentialFieldSuffixes.some((suffix) => normalized.endsWith(suffix));
}

export function assertNoCredentialFields(value: unknown, path = "value", allowRedacted = false): void {
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertNoCredentialFields(child, `${path}[${index}]`, allowRedacted));
  } else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      if (isCredentialFieldName(key)) {
        if (!allowRedacted || child !== "[REDACTED]") {
          throw new TypeError(`${path} contains forbidden credential field ${key}`);
        }
      } else {
        assertNoCredentialFields(child, `${path}.${key}`, allowRedacted);
      }
    }
  }
}

export function redactCredentialFields(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(redactCredentialFields);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key,
    isCredentialFieldName(key) ? "[REDACTED]" : redactCredentialFields(child),
  ]));
}
