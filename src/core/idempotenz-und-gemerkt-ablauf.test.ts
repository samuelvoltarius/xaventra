import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'

import { canonicalJson, makeIdempotencyKey } from './execution-control.js'
import { findRememberedApproval, rememberApproval, rememberedApprovals, REMEMBER_TTL_DAYS } from './action-policy.js'
import { rememberRefusal } from '../tools/owner-approval.js'

// Paket B (Analyse Kern 21.12., D1 + P7). Placeholders only.
describe('Idempotenz-Schlüssel über das ganze Argument-Objekt', () => {
    it('verschachtelte Felder unterscheiden den Schlüssel (früher gleich)', () => {
        const a = makeIdempotencyKey('run-1', 'hass_service', { domain: 'light', data: { brightness: 10 } })
        const b = makeIdempotencyKey('run-1', 'hass_service', { domain: 'light', data: { brightness: 250 } })
        expect(a).not.toBe(b)
        const deep = (value: number) => makeIdempotencyKey('run-1', 'x', { a: [{ b: { c: value } }] })
        expect(deep(1)).not.toBe(deep(2))
    })
    it('stabil: Schlüsselreihenfolge auf jeder Ebene egal, undefined wie fehlend, Datum als Text', () => {
        expect(makeIdempotencyKey('r', 'x', { b: 1, a: { d: 2, c: 3 } })).toBe(makeIdempotencyKey('r', 'x', { a: { c: 3, d: 2 }, b: 1 }))
        expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }))
        expect(canonicalJson({ at: new Date('2026-01-02T03:04:05Z') })).toBe('{"at":"2026-01-02T03:04:05.000Z"}')
        expect(canonicalJson([3, 1])).toBe('[3,1]')
    })
})

describe('Gemerkte Freigaben laufen nach 30 Tagen ab', () => {
    const day = 24 * 60 * 60_000
    const target = 'tool:hass_turn_on:light.beispiel'
    const input = { target, tool: 'hass_turn_on', detail: 'light.beispiel', by: 'owner:test' }

    it(`gilt ${REMEMBER_TTL_DAYS} Tage, danach inert; neu merken verlängert`, () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'gemerkt-ablauf-'))
        const start = Date.UTC(2026, 0, 1)
        expect(rememberApproval(input, { dataDir, now: () => start }).ok).toBe(true)
        expect(findRememberedApproval(target, { dataDir, now: () => start + 29 * day })).not.toBeNull()
        expect(findRememberedApproval(target, { dataDir, now: () => start + 30 * day + 1 })).toBeNull()
        // Still listed (for /freigaben), but no longer used.
        expect(rememberedApprovals({ dataDir })).toHaveLength(1)
        const renewed = rememberApproval(input, { dataDir, now: () => start + 40 * day })
        expect(renewed.ok).toBe(true)
        expect(findRememberedApproval(target, { dataDir, now: () => start + 41 * day })).not.toBeNull()
        expect(rememberedApprovals({ dataDir })).toHaveLength(1)
    })

    it('ältere Einträge ohne Ablaufdatum gelten bis grantedAt + 30 Tage', () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'gemerkt-alt-'))
        mkdirSync(join(dataDir, 'action-policy'), { recursive: true })
        writeFileSync(join(dataDir, 'action-policy', 'trust.json'), JSON.stringify({ version: 1, kinds: {}, gemerkt: {
            'f-0000abcd': { id: 'f-0000abcd', target, tool: 'hass_turn_on', detail: 'light.beispiel', grantedAt: '2026-01-01T00:00:00.000Z', by: 'owner:test', uses: 3 },
        } }))
        expect(findRememberedApproval(target, { dataDir, now: () => Date.UTC(2026, 0, 20) })).not.toBeNull()
        expect(findRememberedApproval(target, { dataDir, now: () => Date.UTC(2026, 1, 15) })).toBeNull()
    })

    it('Shell, Prozesse beenden und Deploy sind nie merkbar; import_skill bleibt merkbar', async () => {
        expect(await rememberRefusal('run_command', 'systemctl restart beispiel')).toBeTruthy()
        expect(await rememberRefusal('process_kill', '4242')).toBeTruthy()
        expect(await rememberRefusal('mesh_deploy', 'root@knoten.example:22')).toBeTruthy()
        expect(await rememberRefusal('delete_file', 'projekt/alt')).toBeTruthy()
        expect(await rememberRefusal('import_skill', 'beispiel-skill')).toBeNull()
    })
})
