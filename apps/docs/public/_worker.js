/**
 * Serves /install.sh and /install.ps1 unchanged, so each fetch shows up in the
 * Pages project's request count. That count is the closest thing we have to a
 * count of new installs: a `curl` or `irm` fetch never reaches Google
 * Analytics, and Pages keeps no request counts for single static files.
 *
 * Why a `_worker.js` in `public/`: it lands in the build output, and Pages
 * runs it from there wherever the project's build root is. A `functions/`
 * folder is read from the build root instead, and a preview build showed
 * Pages never ran one in `apps/docs/`. Pages runs this file as is, so it is
 * plain JavaScript. `_routes.json` beside it limits it to the two installer
 * paths, so no other page runs it.
 *
 * Keep it to this one line. The count comes from Cloudflare running the
 * worker, so it needs no code of its own. Here the worker is the whole site
 * for these two paths: if it throws, the install gets an error page, not the
 * script, and `passThroughOnException` doesn't help (a preview build
 * returned a 503 with it). One line has nothing in it that can throw.
 *
 * It must not read a header, write a log line, or store anything: the
 * telemetry help page promises that. It sets no headers either:
 * `ASSETS.fetch` applies the rules in `_headers`, which stay the one place
 * the installer headers are defined.
 */
export default {
  fetch(request, env) {
    return env.ASSETS.fetch(request);
  },
};
