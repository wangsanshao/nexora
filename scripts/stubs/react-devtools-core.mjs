/**
 * Build-time stub for ink's optional React DevTools integration.
 *
 * Ink imports `react-devtools-core` only in DEV mode, and only after
 * `import.meta.resolve('react-devtools-core')` succeeds. The published package
 * has no dependencies, so that resolve always fails and this module is never
 * reached; the stub exists so the bundle stays self-contained.
 */
export default {
  initialize() {},
  connectToDevTools() {},
};
