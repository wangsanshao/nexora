import { open } from "node:fs/promises";
import path from "node:path";

import {
  appendJournal,
  ensureDirectory,
  publishArtifact,
  publishManifest,
  syncDirectory,
  writeAndSync,
} from "./storage.js";

const stateDirectory = readRequiredEnvironment("NEXORA_DURABILITY_STATE_DIRECTORY");
const scenario = readRequiredEnvironment("NEXORA_DURABILITY_SCENARIO");
if (!process.send) {
  throw new Error("Durability worker requires IPC");
}

await ensureDirectory(stateDirectory);
const journalPath = path.join(stateDirectory, "journal.jsonl");
const artifactDirectory = path.join(stateDirectory, "artifacts");
let directorySyncSupported = await syncDirectory(stateDirectory);

switch (scenario) {
  case "journal-partial": {
    const journal = await open(journalPath, "a", 0o600);
    try {
      await journal.writeFile('{"sequence":1,"type":"partial"', "utf8");
    } finally {
      await journal.close();
    }
    checkpoint();
    break;
  }
  case "journal-full":
    await appendJournal(journalPath, { sequence: 1, type: "full" }, { sync: false });
    checkpoint();
    break;
  case "journal-synced":
    await appendJournal(journalPath, { sequence: 1, type: "synced" }, { sync: true });
    checkpoint();
    break;
  case "artifact-temp-synced":
  case "artifact-durable":
  case "reference-appended":
  case "reference-synced":
  case "reference-rejected-no-dir-sync": {
    const publish = scenario !== "artifact-temp-synced";
    const artifact = await publishArtifact(artifactDirectory, Buffer.from("durable artifact fixture"), {
      publish,
      syncDirectoryEntry: publish,
    });
    directorySyncSupported &&= artifact.directorySyncSupported;
    if (
      (scenario === "reference-appended" ||
        scenario === "reference-synced" ||
        scenario === "reference-rejected-no-dir-sync") &&
      !artifact.directorySyncSupported
    ) {
      checkpoint({ artifact, referenceRejected: true });
      break;
    }
    if (
      scenario === "reference-appended" ||
      scenario === "reference-synced" ||
      scenario === "reference-rejected-no-dir-sync"
    ) {
      await appendJournal(
        journalPath,
        {
          artifact: {
            hash: artifact.hash,
            path: path.relative(stateDirectory, artifact.finalPath),
            size: artifact.size,
          },
          sequence: 1,
          type: "artifact.reference",
        },
        { sync: scenario === "reference-synced" },
      );
    }
    checkpoint({ artifact });
    break;
  }
  case "manifest-temp-synced":
  case "manifest-renamed":
  case "manifest-synced": {
    await writeAndSync(path.join(stateDirectory, "manifest.json"), `${JSON.stringify({ generation: 1 })}\n`);
    directorySyncSupported &&= await syncDirectory(stateDirectory);
    const renameIntoPlace = scenario !== "manifest-temp-synced";
    const manifest = await publishManifest(stateDirectory, 2, {
      renameIntoPlace,
      syncDirectoryEntry: scenario === "manifest-synced",
    });
    if (scenario === "manifest-synced") {
      directorySyncSupported &&= manifest.directorySyncSupported;
    }
    checkpoint({ manifest });
    break;
  }
  default:
    throw new Error(`Unknown durability scenario: ${scenario}`);
}

function checkpoint(details: Record<string, unknown> = {}): void {
  process.send?.({
    type: "checkpoint",
    scenario,
    directorySyncSupported,
    details,
  });
  setInterval(() => undefined, 1_000);
}

function readRequiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}
