# Dev-environment image for the backend, for the team's hosted dev server.
#
# Build context is the repo root so the builder stage can see the full
# pnpm workspace. The runtime stage carries only what's needed to run
# `node dist/index.js`: the bundled output, Playwright runtime deps,
# and the chromium browser.
#
# Local development is unaffected — that path uses Dockerfile.dev +
# docker-compose.dev.yml with `tsx watch` on src/.

# ---------- builder ----------
FROM node:26.13.1-slim AS builder

WORKDIR /app

# Workspace topology + lockfile so pnpm resolves workspace: protocol
# deps. Every package in the workspace needs its package.json present
# even when we filter the install.
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
# The pnpm that `packageManager` in package.json names, from npm: Node
# stopped shipping Corepack in version 25. Read here rather than written
# out, so a pnpm update in package.json reaches every stage.
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"
COPY packages/shared-config/package.json ./packages/shared-config/
COPY packages/shared-config/tsconfig.base.json ./packages/shared-config/
COPY packages/shared-types/package.json ./packages/shared-types/
COPY packages/permissions/package.json ./packages/permissions/
COPY packages/mcp-server/package.json ./packages/mcp-server/
COPY apps/server/package.json ./apps/server/

# Install the server slice + its workspace deps. Includes devDeps
# (esbuild, tsx, types) — needed for the bundle step.
RUN pnpm install --frozen-lockfile --filter @ottotester/server...

# Workspace-package source. All of these carry runtime values the bundler
# must resolve, so their source has to be present in the builder — a
# package.json alone satisfies `pnpm install` and then fails at bundle time
# with "Could not resolve".
#
# shared-types was types-only until it began re-exporting the run-timeout
# constants, making it a real runtime dependency. That was invisible
# everywhere except here: the dev container mounts the whole repo, CI
# typecheck resolves through workspace symlinks, and a host-side
# `pnpm --filter @ottotester/server build` succeeds for the same reason.
# Only this image build COPYs selectively. If you add a workspace package
# the server imports for VALUES rather than types, add its src here.
COPY packages/shared-types/src ./packages/shared-types/src
COPY packages/permissions/src ./packages/permissions/src
COPY packages/mcp-server/src ./packages/mcp-server/src
COPY apps/server/src ./apps/server/src
COPY apps/server/tsconfig.json ./apps/server/
COPY apps/server/scripts ./apps/server/scripts
# Vendored upstream data (currently: the LiteLLM-derived model pricing
# seed). scripts/build.mjs copies this into dist/data/ during the bundle
# step — the runtime stage then ships dist/data/ adjacent to the
# bundled index.js where `seedModelPricingIfEmpty` finds it. Without
# this COPY the build.mjs `cp` would fail (silently warned-and-skipped)
# and the deployed image would ship with no seed file.
COPY apps/server/data ./apps/server/data

# Bundle to dist/index.js — workspace deps + npm runtime deps inlined,
# Playwright family externalized. See scripts/build.mjs.
#
# The build also writes source maps, which hold the full text of every
# source file. Nothing in the image reads them (the server starts without
# a source-map flag), and the image is public, so they are deleted here.
# A local build keeps them for debugging.
RUN pnpm --filter @ottotester/server build \
  && find apps/server/dist -name '*.map' -type f -delete

# ---------- web pages ----------
# The built web pages, so a self-hosted install can run this one image
# with no separate web server (the server serves them when WEB_PAGES_DIR
# is set, see infrastructure/web/webPages.ts). Our hosted deploys still
# serve the pages from the host and leave WEB_PAGES_DIR unset there; the
# extra few MB in the image is the whole cost to them.
#
# The bundle resolves the API and live-update addresses from the page's
# own address, so one build works on any host. The VITE_BUILD_* values
# feed the Settings "Version" section; without them the page falls back
# to its own defaults (there is no .git here). VITE_DOCS_BASE_URL points
# the help panel at the image's own copy of the docs (the docs stage
# below), served at /docs on the same address.
FROM node:26.13.1-slim AS web

WORKDIR /app

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"
COPY packages/shared-config/package.json ./packages/shared-config/
COPY packages/shared-config/tsconfig.base.json ./packages/shared-config/
COPY packages/shared-types/package.json ./packages/shared-types/
COPY packages/permissions/package.json ./packages/permissions/
COPY apps/frontend/package.json ./apps/frontend/
RUN pnpm install --frozen-lockfile --filter @ottotester/frontend...

COPY packages/shared-types ./packages/shared-types
COPY packages/permissions ./packages/permissions
# vite.config.ts reads the shared change-list helper from here, and the
# typecheck needs its declaration file beside it.
COPY scripts/build-metadata.mjs scripts/build-metadata.d.mts ./scripts/
COPY apps/frontend ./apps/frontend

ARG BUILD_VERSION=
ARG BUILD_GIT_SHA=local
ARG BUILD_TIMESTAMP=
ARG BUILD_NUMBER=
ARG BUILD_CHANGES=
RUN VITE_DOCS_BASE_URL=/docs \
    VITE_BUILD_VERSION="$BUILD_VERSION" \
    VITE_BUILD_GIT_SHA="$BUILD_GIT_SHA" \
    VITE_BUILD_TIMESTAMP="$BUILD_TIMESTAMP" \
    VITE_BUILD_NUMBER="$BUILD_NUMBER" \
    VITE_BUILD_CHANGES="$BUILD_CHANGES" \
    pnpm --filter @ottotester/frontend build

# ---------- third-party notices ----------
# The notices for every npm package the image ships, generated from the
# packages this build installs, never from a committed copy. It covers each
# part the image holds: the server, the web pages, the docs and the setup
# wizard (the root package). It runs on the
# processor the image is built for, so the notices match that build.
# The generator also runs the license check, so a copyleft package or one
# whose license can't be read stops the build here. See scripts/check-licenses.mjs.
FROM node:26.13.1-slim AS notices

WORKDIR /app

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"
COPY packages/shared-config/package.json ./packages/shared-config/
COPY packages/shared-types/package.json ./packages/shared-types/
COPY packages/permissions/package.json ./packages/permissions/
COPY packages/mcp-server/package.json ./packages/mcp-server/
COPY apps/server/package.json ./apps/server/
COPY apps/frontend/package.json ./apps/frontend/
COPY apps/docs/package.json ./apps/docs/
# Not --prod: the setup wizard ships the root package's whole install,
# development packages included (Ink, React, tsx), so the generator needs
# them here. It reads only production packages for every other part.
RUN pnpm install --frozen-lockfile --ignore-scripts \
      --filter . --filter @ottotester/server... --filter @ottotester/frontend... --filter @ottotester/docs...
COPY scripts/check-licenses.mjs scripts/license-overrides.json ./scripts/
COPY scripts/license-texts ./scripts/license-texts
RUN node scripts/check-licenses.mjs notices /THIRD-PARTY-NOTICES.txt

# ---------- docs ----------
# The docs site (apps/docs), built for /docs/ so the server serves it from
# the install's own address (see infrastructure/web/webPages.ts). The help
# panel and the full docs then work with no internet and describe this
# release, not whatever the public site says today. Built with analytics
# off: no analytics script and no consent bar.
#
# Runs `astro build` itself, not the package's build script, whose prebuild
# step copies the self-host install scripts in: only the public docs site
# hands those out. Any copies already in the folder are deleted first.
# serve-under-base.mjs then puts /docs/ in front of the links authors
# wrote, and fails the build on a link that leaves the docs, matches no
# page or points at the public site, on anything loaded from another
# host, and on an install script left in.
FROM node:26.13.1-slim AS docs

WORKDIR /app

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"
COPY apps/docs/package.json ./apps/docs/
RUN pnpm install --frozen-lockfile --filter @ottotester/docs...

COPY apps/docs ./apps/docs
# The License page shows these two files' text, read from outside the docs
# folder at build time.
COPY LICENSE ./LICENSE
COPY tools/demo-app/NOTICE ./tools/demo-app/NOTICE
# The License page links the npm packages' notices, generated by the
# notices stage above, so the docs serve them at /docs/third-party-notices.txt.
COPY --from=notices /THIRD-PARTY-NOTICES.txt ./apps/docs/public/third-party-notices.txt
RUN rm -f apps/docs/public/install.sh apps/docs/public/install.ps1 \
  && cd apps/docs \
  && DOCS_BASE_PATH=/docs pnpm exec astro build \
  && node scripts/serve-under-base.mjs dist /docs

# ---------- setup wizard ----------
# The same setup wizard a clone runs (scripts/installer), with the few root
# packages it needs (Ink, React, tsx), so the self-host installer can run it
# inside this image against an install folder. One wizard, two ways in;
# the questions are never written twice.
FROM node:26.13.1-slim AS wizard

WORKDIR /app/installer

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"
RUN pnpm install --frozen-lockfile --filter .

COPY scripts/installer ./scripts/installer
COPY scripts/_lib ./scripts/_lib
# OttoCloud's reply shape, shared with the server; the wizard imports this
# one file by its path, so the rest of the package stays out.
COPY packages/shared-types/src/modelRecommendations.ts ./packages/shared-types/src/modelRecommendations.ts
COPY .env.example ./.env.example
# The shipped price list, at the same path relative to the wizard as in a
# clone: the wizard only suggests a model the install will have a price for.
COPY apps/server/data/model-prices-seed.json ./apps/server/data/model-prices-seed.json

# ---------- Playwright version ----------
# The Playwright the server's lockfile resolves, installed and checked
# against the lockfile's fingerprints by pnpm, then its browser installer
# (the playwright-core package) copied out on its own. The runtime stage
# installs the browsers with exactly this copy, so the lockfile stays the
# one source of the version, with no separate pin and nothing fetched
# outside it. And because the browser steps see only this copy, a release
# that changes the lockfile but not Playwright keeps the browser layers,
# which are most of the image, and an update does not download them again.
FROM node:26.13.1-slim AS playwright-version

WORKDIR /app

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"
COPY packages/shared-config/package.json ./packages/shared-config/
COPY packages/shared-types/package.json ./packages/shared-types/
COPY packages/permissions/package.json ./packages/permissions/
COPY packages/mcp-server/package.json ./packages/mcp-server/
COPY apps/server/package.json ./apps/server/
RUN pnpm install --frozen-lockfile --filter @ottotester/server --prod \
  && cd apps/server \
  && core=$(node -p "path.dirname(require.resolve('playwright-core/package.json', { paths: [path.dirname(require.resolve('playwright/package.json'))] }))") \
  && cp -rL "$core" /playwright-core \
  && test -f /playwright-core/cli.js

# ---------- runtime ----------
# Ordered so a release changes as few layers as possible. An update
# downloads only the layers that changed, and a layer is rebuilt, with a new
# fingerprint, whenever any step above it changed. So the steps that change
# rarely come first: git, then the browsers (which change only with the
# Playwright version), then the server's runtime packages (which change
# with the lockfile), then files that change only when they are edited. The
# server bundle, the web pages and the Compose file, which change every
# release, come last.
FROM node:26.13.1-slim AS runtime

WORKDIR /app

# git binary — required at runtime for the per-app source repo plumbing.
# simple-git shells out for `git worktree` operations.
# tini: the container's first process (see ENTRYPOINT below).
# iptables: the firewall rule that keeps a team's test code away from the
# databases and the cloud metadata addresses (`testUser.ts`).
RUN apt-get update && apt-get install -y --no-install-recommends git iptables tini \
  && rm -rf /var/lib/apt/lists/*

# Each run's test code runs as a user id of its own, a number with no
# account here (`reserveRunUser` in infrastructure/playwright/testUser.ts),
# so no test user is created. The browsers go in a shared folder, not the
# server's home folder, which those ids can't open.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
# Live runs' working folders, outside the state folder (`getLiveRunsRoot`).
# A fixed path, so a deployment mounts a disk with room here; unmounted, it
# is the container's own layer. Outside an image it falls back to the
# machine's temp folder.
ENV RUN_CHECKOUT_DIR=/run-checkouts

# Playwright system deps (apt) + all three browsers. Replay
# templates expose a browser selector (chromium / firefox / webkit), so
# every engine must be available at runtime. Both run the lockfile's own
# playwright-core from the stage above, mounted only while they run, so it
# adds no layer. That copy is their only input, so they stay cache-valid
# until the Playwright version changes. A lockfile change that keeps the
# version does not touch them.
#
# Image-size note: adds ~300 MB vs the chromium-only baseline. Accepted
# because multi-browser replay was the customer ask; image footprint is
# the price.
RUN --mount=type=bind,from=playwright-version,source=/playwright-core,target=/opt/playwright-core \
    node /opt/playwright-core/cli.js install-deps chromium firefox webkit
RUN --mount=type=bind,from=playwright-version,source=/playwright-core,target=/opt/playwright-core \
    node /opt/playwright-core/cli.js install chromium firefox webkit \
  && chmod -R a+rX /ms-playwright

# Re-resolve the production-only deps for the server slice. This pulls
# in just the externals the bundle still expects at runtime (the
# Playwright family — see external[] in scripts/build.mjs) plus their
# transitive deps. Then a check that the Playwright it installed is the
# version the browsers above were installed for, so a mismatch stops the
# build instead of shipping browsers the server can't find.
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"
COPY packages/shared-config/package.json ./packages/shared-config/
COPY packages/shared-types/package.json ./packages/shared-types/
COPY packages/permissions/package.json ./packages/permissions/
COPY packages/mcp-server/package.json ./packages/mcp-server/
COPY apps/server/package.json ./apps/server/
RUN --mount=type=bind,from=playwright-version,source=/playwright-core,target=/opt/playwright-core \
    pnpm install --frozen-lockfile --filter @ottotester/server --prod \
  && browsers=$(node -p "require('/opt/playwright-core/package.json').version") \
  && installed=$(cd apps/server && pnpm exec playwright --version) \
  && if [ "$installed" != "Version $browsers" ]; then \
       echo "The browsers were installed for Playwright $browsers, but the server has: $installed" >&2; \
       exit 1; \
     fi

# The setup wizard, for the self-host installer. Run from /app/installer:
#   node --import tsx scripts/installer/main.mjs <install>/.env .env.example --address <url>
COPY --from=wizard /app/installer /app/installer

# The `ottotester` helper (bash and PowerShell), which the installer copies
# into the install folder so it matches this image's version. CR stripped,
# in case a checkout gave the bash one Windows line endings anyway.
COPY scripts/install/ottotester scripts/install/ottotester.ps1 /app/install/
RUN sed -i 's/\r$//' /app/install/ottotester && chmod +x /app/install/ottotester

# The license travels with every copy, as its own terms require, and each
# image carries the terms its version was released under. A link to a live
# page would let an edit change the terms of copies people already have.
COPY LICENSE /app/LICENSE
# The notices of the npm packages inside, as their licenses require, from
# the notices stage above. The docs carry their own copy, at
# /docs/third-party-notices.txt.
COPY --from=notices /THIRD-PARTY-NOTICES.txt /app/THIRD-PARTY-NOTICES.txt

# The image's own copy of the docs, inside the web pages folder, where the
# server serves it at /docs/. Before the bundle and the web pages because it
# changes only when the docs do, so a release that leaves them alone keeps
# this layer. The web pages copied in next sit beside it.
COPY --from=docs /app/apps/docs/dist /app/web/docs
RUN test -s /app/THIRD-PARTY-NOTICES.txt && test -s /app/web/docs/third-party-notices.txt

# Bundle output from builder.
COPY --from=builder /app/apps/server/dist ./apps/server/dist

# The web pages, served by the server because WEB_PAGES_DIR is set.
# Where a web server in front already serves the pages, as in our hosted
# deploys, this copy and the docs above simply go unused: those deploys
# build their own pages, which read the public docs site.
COPY --from=web /app/apps/frontend/dist /app/web
ENV WEB_PAGES_DIR=/app/web

# No source maps in our own output. They would hand anyone who pulls this
# public image the full source, comments included. The builder deletes the
# server's maps and the web build writes none; this stops the build if
# either ever leaks one back in. Third-party packages under node_modules
# may carry maps of their own public code, and are not checked.
RUN leftover=$(find /app/apps/server/dist /app/web -name '*.map' -type f) \
  && if [ -n "$leftover" ]; then \
       echo "Source maps must not ship in the image. Found:" >&2; \
       echo "$leftover" >&2; \
       exit 1; \
     fi

# The self-host Compose file, pinned to this exact image. The installer
# and the update helper copy it out of the image, so the Compose file and
# the image can never disagree about the version. IMAGE_NAME and
# IMAGE_TAG are passed by the release workflow; a local build gets a
# local name, which is fine because nothing installs from it.
ARG IMAGE_NAME=ottotester
ARG IMAGE_TAG=local
COPY docker-compose.yml /app/compose/docker-compose.yml
# The demo app's image is the app image's name with -demo, and the
# embedding model's is the name with -embeddings, both with the same tag.
# CR stripped, as for the helper above: the installer reads the image lines
# with sed, and a Windows checkout's line endings would end each name in \r.
RUN sed -i -e 's/\r$//' \
           -e 's#${OTTOTESTER_IMAGE[^}]*}#'"${IMAGE_NAME}:${IMAGE_TAG}"'#' \
           -e 's#${OTTOTESTER_DEMO_IMAGE[^}]*}#'"${IMAGE_NAME}-demo:${IMAGE_TAG}"'#' \
           -e 's#${OTTOTESTER_EMBEDDINGS_IMAGE[^}]*}#'"${IMAGE_NAME}-embeddings:${IMAGE_TAG}"'#' /app/compose/docker-compose.yml \
  && grep -qF "image: ${IMAGE_NAME}:${IMAGE_TAG}" /app/compose/docker-compose.yml \
  && grep -qF "image: ${IMAGE_NAME}-demo:${IMAGE_TAG}" /app/compose/docker-compose.yml \
  && grep -qF "image: ${IMAGE_NAME}-embeddings:${IMAGE_TAG}" /app/compose/docker-compose.yml \
  && ! grep -qF '${OTTOTESTER_IMAGE' /app/compose/docker-compose.yml \
  && ! grep -qF '${OTTOTESTER_DEMO_IMAGE' /app/compose/docker-compose.yml \
  && ! grep -qF '${OTTOTESTER_EMBEDDINGS_IMAGE' /app/compose/docker-compose.yml

WORKDIR /app/apps/server

# Build metadata — passed via `--build-arg` from the deploy workflow,
# read by /api/build-info at runtime. Defaults keep the image runnable
# without metadata; missing values are themselves a useful signal
# ('local' commit, process-start timestamp, fallback version).
# The args: BUILD_GIT_SHA and BUILD_TIMESTAMP; BUILD_VERSION (set to
# `build.<github.run_number>` in CI); BUILD_NUMBER (`git rev-list --count`
# of the built commit — a monotonic value comparable across localhost /
# dev / prod); BUILD_CHANGES (the JSON-stringified auto-generated change
# list since the last release tag). DEPLOYED_AT is intentionally NOT a build arg —
# it's written to /opt/ottotester/.env.deploy at SSM rollout time so it
# varies per environment even when two envs run the same image.
ARG BUILD_VERSION=
ARG BUILD_GIT_SHA=local
ARG BUILD_TIMESTAMP=
ARG BUILD_NUMBER=
ARG BUILD_CHANGES=
ENV BUILD_VERSION=${BUILD_VERSION}
ENV BUILD_GIT_SHA=${BUILD_GIT_SHA}
ENV BUILD_TIMESTAMP=${BUILD_TIMESTAMP}
ENV BUILD_NUMBER=${BUILD_NUMBER}
ENV BUILD_CHANGES=${BUILD_CHANGES}

EXPOSE 3001

# tini runs as the container's first process, so it collects processes
# whose parent has gone, such as those a run's test code started and left
# behind when the run ends. Neither node nor pnpm does that as the first
# process, and left uncollected they pile up with every run.
ENTRYPOINT ["tini", "--"]
CMD ["node", "dist/index.js"]
