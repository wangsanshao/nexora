/**
 * Bounds for custom commands (docs/adr/ADR-0049-custom-commands.md).
 *
 * Every limit fails closed: a file or invocation over its bound is refused with
 * a stable code, never truncated, because a silently shortened command is a
 * different command.
 */
export const commandLimits = Object.freeze({
  /** One command file, bytes. The largest known sample is 6.5 KiB. */
  maxFileBytes: 32 * 1024,
  maxFrontmatterBytes: 4 * 1024,
  maxDescriptionChars: 200,
  /** Description derived from the first body line when frontmatter has none. */
  maxDerivedDescriptionChars: 80,
  maxArgumentHintChars: 80,
  maxNameChars: 64,
  maxNameSegments: 3,
  maxSegmentChars: 32,
  maxCommandsPerLayer: 256,
  maxCommandsTotal: 512,
  /** Directory entries examined per layer before the scan stops. */
  maxScannedEntriesPerLayer: 2048,
  /** Text after the command name, bytes. */
  maxArgumentBytes: 8 * 1024,
  /** Expanded message, bytes. Far below the 262,144 B single-prompt hard limit. */
  maxExpandedBytes: 64 * 1024,
  maxDiagnostics: 64,
});
