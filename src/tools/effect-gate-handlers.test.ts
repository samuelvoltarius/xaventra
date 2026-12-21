import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Paket B: delete_file did `rmSync(path, {recursive, force})` on any path. The boundary
// now lives in the handler, so it holds on every path that reaches it — also when a
// call does not come through the governed executor (mesh guest, legacy registry/CLI).
// Placeholders only.
vi.mock('../users/multi-user-middleware.js', () => ({
    getUserPermission: (id: string) => id === 'owner-1' ? 'owner' : 'guest',
    isToolAllowed: () => true, getToolRestrictionMessage: () => 'nein',
}))

let workspace = ''
let outside = ''
let tools: Record<string, any> = {}
const previousRoot = process.env.XAVENTRA_WORKSPACE_ROOT
beforeAll(async () => {
    workspace = mkdtempSync(join(tmpdir(), 'xav-handler-'))
    outside = mkdtempSync(join(tmpdir(), 'xav-draussen-'))
    process.env.XAVENTRA_WORKSPACE_ROOT = workspace
    const mod: Record<string, unknown> = await import('./complete-registry.js')
    const definitions = Object.values(mod).filter(Array.isArray).flat() as any[]
    tools = Object.fromEntries(definitions.filter(tool => tool?.name && typeof tool.handler === 'function').map(tool => [tool.name, tool]))
}, 60_000)
afterAll(() => {
    if (previousRoot === undefined) delete process.env.XAVENTRA_WORKSPACE_ROOT
    else process.env.XAVENTRA_WORKSPACE_ROOT = previousRoot
})

describe('delete_file-Handler: Grenze im Werkzeug selbst', () => {
    it('außerhalb des Arbeitsbereichs: nie gelöscht (Datei und Ordner)', async () => {
        const file = join(outside, 'wichtig.txt')
        writeFileSync(file, 'x')
        const result = await tools.delete_file.handler({ path: file })
        expect(result).toMatchObject({ success: false })
        expect(existsSync(file)).toBe(true)
        await tools.delete_file.handler({ path: outside })
        expect(existsSync(outside)).toBe(true)
        await tools.delete_file.handler({ path: '../' })
        expect(existsSync(workspace)).toBe(true)
    })

    it('Ordner im Arbeitsbereich ohne Code: bleibt stehen', async () => {
        const dir = join(workspace, 'ordner')
        mkdirSync(join(dir, 'tief'), { recursive: true })
        writeFileSync(join(dir, 'tief', 'a.txt'), 'x')
        const result = await tools.delete_file.handler({ path: 'ordner', authorizationUserId: 'owner-1', channel: 'telegram' })
        expect(String(result)).toContain('/freigabe delete_file ordner')
        expect(existsSync(join(dir, 'tief', 'a.txt'))).toBe(true)
    })

    it('einzelne Datei im Arbeitsbereich: wird gelöscht, nicht rekursiv', async () => {
        const file = join(workspace, 'weg.txt')
        writeFileSync(file, 'x')
        expect(await tools.delete_file.handler({ path: 'weg.txt' })).toMatchObject({ success: true, deleted: 'file' })
        expect(existsSync(file)).toBe(false)
    })
})

describe('Andere Wege ohne zentralen Executor werden ebenso geprüft', () => {
    it('run_command/process_kill/mesh_deploy ohne Identität und Code: nichts ausgeführt', async () => {
        const marker = join(workspace, 'nie-erzeugt.txt')
        const run = await tools.run_command.handler({ command: `node -e "require('fs').writeFileSync('${marker.replace(/\\/g, '/')}','x')"` })
        expect(String(run)).toMatch(/Freigabe|nicht ausgeführt/)
        expect(existsSync(marker)).toBe(false)
        expect(String(await tools.process_kill.handler({ target: '4242' }))).toMatch(/nicht ausgeführt/)
        expect(String(await tools.mesh_deploy.handler({ host: 'knoten.example' }))).toMatch(/nicht ausgeführt/)
    })

    it('write_file in ein Nie-Ziel im Arbeitsbereich: nie', async () => {
        const result = await tools.write_file.handler({ path: 'backups/neu.txt', content: 'x' })
        expect(result).toMatchObject({ success: false, neverList: true })
        expect(existsSync(join(workspace, 'backups', 'neu.txt'))).toBe(false)
    })
})
