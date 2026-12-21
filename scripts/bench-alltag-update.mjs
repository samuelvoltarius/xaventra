#!/usr/bin/env node
// Alltags-Testbank: Ratsche bewusst neu schreiben (src/e2e/alltag/alltag-ratsche.json).
// Plattformneutral (Windows/Linux/macOS): setzt ALLTAG_RATSCHE_UPDATE=1 und startet vitest.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs')
const result = spawnSync(process.execPath, [vitest, 'run', 'src/e2e/alltag'], {
    stdio: 'inherit',
    env: { ...process.env, ALLTAG_RATSCHE_UPDATE: '1' },
})
process.exit(result.status ?? 1)
