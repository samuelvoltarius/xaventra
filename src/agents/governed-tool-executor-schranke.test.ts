import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Paket B (Analyse Kern 21.12.): the gate sits in the ONE execution boundary of a chat
// run. Before 2.92.x delete_file/run_command/process_kill/send_file/mesh_deploy ran
// straight through, the Nie-Liste was only an info tool, nested arguments were dropped
// from the idempotency key and a read-back after a switch came from the cache.
// Placeholders only.
const mocks = vi.hoisted(() => ({ authorize: vi.fn(), fence: vi.fn() }))
vi.mock('./tool-authorization.js', async importOriginal => ({
    ...await importOriginal<typeof import('./tool-authorization.js')>(),
    authorizeToolExecution: mocks.authorize,
}))
vi.mock('../core/execution-control.js', async importOriginal => ({
    ...await importOriginal<typeof import('../core/execution-control.js')>(),
    assertMissionFenceForContent: mocks.fence,
}))
vi.mock('../users/multi-user-middleware.js', () => ({
    getUserPermission: (id: string) => id === 'owner-1' ? 'owner' : 'guest',
    isToolAllowed: () => true, getToolRestrictionMessage: () => 'nein',
}))

import { createGovernedToolExecutor } from './governed-tool-executor.js'
import { IdempotencyStore } from '../core/execution-control.js'
import { issueSetupConfirmation, setupConfirmationPrincipal } from '../core/setup-confirmation.js'
import { toolApprovalTarget } from '../tools/owner-approval.js'

let workspace = ''
const previousRoot = process.env.XAVENTRA_WORKSPACE_ROOT
beforeAll(async () => {
    await import('../tools/complete-registry.js')  // cold import takes seconds
    workspace = mkdtempSync(join(tmpdir(), 'xav-schranke-'))
    mkdirSync(join(workspace, 'projekt', 'alt'), { recursive: true })
    writeFileSync(join(workspace, 'projekt', 'notiz.txt'), 'x')
    process.env.XAVENTRA_WORKSPACE_ROOT = workspace
}, 60_000)
afterAll(() => {
    if (previousRoot === undefined) delete process.env.XAVENTRA_WORKSPACE_ROOT
    else process.env.XAVENTRA_WORKSPACE_ROOT = previousRoot
})
beforeEach(() => {
    mocks.authorize.mockReset().mockImplementation(async (_name: string, args: Record<string, unknown>) => args)
    mocks.fence.mockReset().mockResolvedValue(undefined)
})

function executor(execute: (name: string, args: Record<string, unknown>) => Promise<unknown>, who = 'owner-1') {
    const store = new IdempotencyStore(join(mkdtempSync(join(tmpdir(), 'xav-governed-')), 'records.json'))
    return createGovernedToolExecutor({
        kernel: { assertCanExecute() {}, contract: { id: `contract-${Math.random()}`, allowedChanges: { readOnly: false, externalSideEffects: true } } } as any,
        store, userId: who, authUserId: who, channel: 'telegram', content: 'mach das', internal: false,
        isBlocked: () => false, block: () => {}, execute, record: vi.fn(),
    })
}
const code = (tool: string, detail: string) => issueSetupConfirmation(setupConfirmationPrincipal('telegram', 'owner-1'), toolApprovalTarget(tool, detail))

describe('Schranke im zentralen Executor', () => {
    it('delete_file auf einen Ordner: ohne Code läuft der Handler nicht, die Antwort nennt die /freigabe-Zeile', async () => {
        const execute = vi.fn(async () => ({ success: true }))
        const result = await executor(execute)('delete_file', { path: 'projekt/alt' })
        expect(execute).not.toHaveBeenCalled()
        expect(String(result)).toContain('/freigabe delete_file projekt/alt')
    })

    it('mit dem Code des Owners genau dieser Aufruf; ein Datei-Löschen im Arbeitsbereich bleibt frei', async () => {
        const execute = vi.fn(async () => ({ success: true }))
        const run = executor(execute)
        await run('delete_file', { path: 'projekt/alt', confirm: code('delete_file', 'projekt/alt') })
        await run('delete_file', { path: 'projekt/notiz.txt' })
        expect(execute).toHaveBeenCalledTimes(2)
    })

    it('Umgehung nicht möglich: erfundener Code, Code für anderes Ziel/Werkzeug, Code eines Nicht-Owners', async () => {
        const execute = vi.fn(async () => ({ success: true }))
        const run = executor(execute)
        await run('delete_file', { path: 'projekt/alt', confirm: 'A1B2C3D4E5F6A1B2C3D4E5F6' })
        await run('delete_file', { path: 'projekt/alt', confirm: code('delete_file', 'projekt') })
        await run('delete_file', { path: 'projekt/alt', confirm: code('run_command', 'projekt/alt') })
        await executor(execute, 'guest-1')('delete_file', { path: 'projekt/alt', confirm: code('delete_file', 'projekt/alt') })
        expect(execute).not.toHaveBeenCalled()
    })

    it('Nie-Liste wirkt im Chat-Weg hart: außerhalb des Arbeitsbereichs, rm -rf /, Secrets — auch mit passendem Code', async () => {
        const execute = vi.fn(async () => ({ success: true }))
        const run = executor(execute)
        const outside = join(tmpdir(), 'fremd')
        const results = [
            await run('delete_file', { path: outside, confirm: code('delete_file', outside) }),
            await run('run_command', { command: 'rm -rf /', confirm: code('run_command', 'rm -rf /') }),
            await run('run_command', { command: 'cat .env' }),
            await run('ssh_command', { host: 'knoten.example', command: 'ufw disable', confirm: code('ssh_command', 'knoten.example: ufw disable') }),
            await run('send_file', { path: join(workspace, '.env') }),
        ]
        expect(execute).not.toHaveBeenCalled()
        for (const result of results) expect(result).toMatchObject({ success: false, neverList: true })
    })

    it('run_command: Lesebefehle frei, Verkettung/Schreiben braucht Code; process_kill, mesh_deploy, send_file außerhalb ebenso', async () => {
        const execute = vi.fn(async () => ({ success: true }))
        const run = executor(execute)
        await run('run_command', { command: 'df -h' })
        expect(execute).toHaveBeenCalledTimes(1)
        for (const [name, args] of [
            ['run_command', { command: 'df -h; rm projekt/notiz.txt' }],
            ['run_command', { command: 'systemctl restart beispiel' }],
            ['process_kill', { target: '4242' }],
            ['mesh_deploy', { host: 'knoten.example' }],
            ['send_file', { path: join(homedir(), 'Dokumente-beispiel', 'bericht.pdf') }],
            ['ssh_command', { host: 'knoten.example', command: 'reboot' }],
        ] as const) {
            const result = await run(name, args as Record<string, unknown>)
            expect(String(result), name).toMatch(/\/freigabe /)
        }
        expect(execute).toHaveBeenCalledTimes(1)
        await run('run_command', { command: 'systemctl restart beispiel', confirm: code('run_command', 'systemctl restart beispiel') })
        expect(execute).toHaveBeenCalledTimes(2)
    })
})

describe('Idempotenz-Schlüssel und Lese-Cache', () => {
    it('zwei hass_service-Aufrufe mit verschiedenem verschachteltem data laufen beide', async () => {
        const execute = vi.fn(async () => ({ success: true }))
        const run = executor(execute)
        await run('hass_service', { domain: 'light', service: 'turn_on', data: { entity_id: 'light.beispiel', brightness: 10 } })
        const second: any = await run('hass_service', { domain: 'light', service: 'turn_on', data: { entity_id: 'light.beispiel', brightness: 250 } })
        expect(execute).toHaveBeenCalledTimes(2)
        expect(second.replayed).toBeUndefined()
        // Same arguments (other key order) still replay.
        const third: any = await run('hass_service', { service: 'turn_on', domain: 'light', data: { brightness: 250, entity_id: 'light.beispiel' } })
        expect(execute).toHaveBeenCalledTimes(2)
        expect(third.replayed).toBe(true)
    })

    it('Rücklesen nach dem Schalten kommt nicht aus dem Cache; ohne Schreiben dazwischen schon', async () => {
        let state = 'off'
        const execute = vi.fn(async (name: string) => {
            if (name === 'hass_turn_on') { state = 'on'; return { success: true } }
            return { entity_id: 'switch.beispiel', state }
        })
        const run = executor(execute)
        expect(await run('hass_get', { entity_id: 'switch.beispiel' })).toMatchObject({ state: 'off' })
        expect(await run('hass_get', { entity_id: 'switch.beispiel' })).toMatchObject({ state: 'off', replayed: true })
        await run('hass_turn_on', { entity_id: 'switch.beispiel' })
        const readBack: any = await run('hass_get', { entity_id: 'switch.beispiel' })
        expect(readBack).toMatchObject({ state: 'on' })
        expect(readBack.replayed).toBeUndefined()
        expect(execute).toHaveBeenCalledTimes(3)
    })

    it('eine wiederholte Schreibaktion bleibt geschützt (kein zweites Schalten)', async () => {
        const execute = vi.fn(async () => ({ success: true }))
        const run = executor(execute)
        await run('hass_turn_on', { entity_id: 'switch.beispiel' })
        await run('hass_get', { entity_id: 'switch.beispiel' })
        expect(await run('hass_turn_on', { entity_id: 'switch.beispiel' })).toMatchObject({ replayed: true })
        expect(execute).toHaveBeenCalledTimes(2)
    })
})
