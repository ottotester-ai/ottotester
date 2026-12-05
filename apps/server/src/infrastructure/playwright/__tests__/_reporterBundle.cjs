/**
 * Loads the run reporter bundle's text the way a run's Playwright process
 * loads `results-reporter.cjs`. Returns the bundle's exports; `default` is
 * the class. The bundle needs nothing but Node, so it gets Node's own
 * `require`, and it saves with the global `fetch`, which a test stands in
 * for or points at a real server.
 *
 * The one loader for every test that checks the bundle a run loads.
 * CommonJS, so a harness file Playwright loads in its own process can
 * require it as well as the vitest tests (through `_reporterBundle.ts`).
 */
function loadReporterBundle(code) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', code)(require, mod, mod.exports)
  return mod.exports
}

module.exports = { loadReporterBundle }
