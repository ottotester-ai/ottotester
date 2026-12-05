#!/usr/bin/env node
/**
 * Copies the self-host install scripts into the docs site's public folder,
 * so the site serves them at /install.sh and /install.ps1. Runs before the
 * docs site builds or starts (see apps/docs/package.json).
 *
 * Copied rather than kept twice: scripts/install/ stays the only source, and
 * the copies are git-ignored. Built-ins only, because it runs before any
 * install step can be assumed.
 */
import { copyFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const publicDir = join(here, '..', '..', 'apps', 'docs', 'public')

for (const name of ['install.sh', 'install.ps1']) {
  copyFileSync(join(here, name), join(publicDir, name))
}
console.log('copied install.sh and install.ps1 into the docs site')
