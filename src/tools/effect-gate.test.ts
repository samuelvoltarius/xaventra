import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Paket B (Analyse Kern 21.12., P1): one decision allow / owner code / never for the
// effect tools that had no approval. Placeholders only: invented paths, hosts and names.
const perms = vi.hoisted(() => ({ getUserPermission: vi.fn((id: string) => id === 'owner-1' ? 'owner' : 'guest') }))
vi.mock('../users/multi-user-middleware.js', () => ({ ...perms, isToolAllowed: () => true, getToolRestrictionMessage: () => 'nein' }))

import { commandNeverReason, effectGateDecision, effectGateForHandler, effectGateRefusal, EFFECT_GATED_APPROVAL_TOOLS, isReadOnlyCommand } from './effect-gate.js'
import { withExecutionPolicyContext } from '../core/lifecycle-policy.js'
import { issueSetupConfirmation, setupConfirmationPrincipal } from '../core/setup-confirmation.js'
import { toolApprovalTarget } from './owner-approval.js'

let workspace = ''
const previousRoot = process.env.XAVENTRA_WORKSPACE_ROOT
beforeAll(async () => {
    await import('./complete-registry.js')  // cold import of the registry takes seconds
    workspace = mkdtempSync(join(tmpdir(), 'xav-gate-'))
    mkdirSync(join(workspace, 'notizen', 'alt'), { recursive: true })
    writeFileSync(join(workspace, 'notizen', 'einkauf.txt'), 'Milch')
    mkdirSync(join(workspace, 'backups'), { recursive: true })
    writeFileSync(join(workspace, 'backups', 'stand.tar'), 'x')
    process.env.XAVENTRA_WORKSPACE_ROOT = workspace
}, 60_000)
afterAll(() => {
    if (previousRoot === undefined) delete process.env.XAVENTRA_WORKSPACE_ROOT
    else process.env.XAVENTRA_WORKSPACE_ROOT = previousRoot
})

const owner = { authorizationUserId: 'owner-1', channel: 'telegram', userId: 'owner-1' }
const principal = setupConfirmationPrincipal('telegram', 'owner-1')

describe('run_command: Lesebefehle frei, alles andere Code', () => {
    it.each([
        'ls -la', 'df -h', 'uptime', 'cat notizen/einkauf.txt', 'systemctl status beispiel', 'git status', 'git log --oneline -5',
        'docker ps', 'free -m', 'tail -n 50 app.log', 'journalctl -u beispiel -n 20', 'nvidia-smi', 'node --version', 'cd notizen',
    ])('frei: %s', command => expect(isReadOnlyCommand(command)).toBe(true))

    it.each([
        'ls; rm -rf notizen', 'ls && touch x', 'cat a | sh', 'echo hi > datei.txt', 'cat < x', 'echo $(whoami)', 'echo `id`',
        'ls\nrm x', 'rm notizen/einkauf.txt', 'systemctl restart beispiel', 'git push', 'git -c core.pager=x log', 'git diff --output=x',
        'find . -delete', 'find . -exec rm {} ;', 'tail -f app.log', 'date -s 2020-01-01', 'hostname neu', './ls', '/tmp/ls',
        'FOO=1 ls', 'docker rm beispiel', 'curl https://example.com', 'npm install', 'sort -o x y', 'ip link set eth0 down', 'ipconfig /release',
    ])('Code nötig: %s', command => expect(isReadOnlyCommand(command)).toBe(false))

    it('Nie-Liste: hart, auch für reine Lesebefehle mit Geheimnissen', async () => {
        for (const command of ['rm -rf /', 'mkfs.ext4 /dev/sdz', 'cat .env', 'cat ~/.ssh/id_ed25519', 'grep -r token .', 'printenv',
            'ufw allow 22', 'tailscale down', 'visudo', 'rm -rf backups/stand', 'npx prisma migrate deploy', 'cat xaventra.config.json']) {
            expect(await commandNeverReason(command), command).toBeTruthy()
        }
        for (const command of ['ls -la', 'ufw status', 'tailscale status', 'rm notizen/einkauf.txt', 'systemctl restart beispiel']) {
            expect(await commandNeverReason(command), command).toBeNull()
        }
    })

    it('Entscheidung: frei / Code mit dem Befehl als Detail / nie', async () => {
        expect(await effectGateDecision('run_command', { command: 'df -h' })).toEqual({ kind: 'allow' })
        expect(await effectGateDecision('run_command', { command: 'systemctl restart beispiel' })).toEqual({ kind: 'approval', detail: 'systemctl restart beispiel' })
        expect((await effectGateDecision('run_command', { command: 'rm -rf /' })).kind).toBe('never')
    })
})

describe('Dateien, Prozesse, Versand, Deploy, SSH', () => {
    it('delete_file: Datei im Arbeitsbereich frei, Ordner Code, außerhalb/Backups/geschützt nie', async () => {
        expect(await effectGateDecision('delete_file', { path: 'notizen/einkauf.txt' })).toEqual({ kind: 'allow' })
        expect(await effectGateDecision('delete_file', { path: 'notizen/alt' })).toEqual({ kind: 'approval', detail: 'notizen/alt' })
        for (const path of ['../ausserhalb.txt', join(tmpdir(), 'irgendwo'), '.', 'backups/stand.tar', '.env', 'src/core/x.ts', '.git/config', 'package.json']) {
            expect((await effectGateDecision('delete_file', { path })).kind, path).toBe('never')
        }
    })
    it('write_file: im Arbeitsbereich frei, außerhalb und Nie-Ziele nie', async () => {
        expect(await effectGateDecision('write_file', { path: 'notizen/neu.md' })).toEqual({ kind: 'allow' })
        expect((await effectGateDecision('write_file', { path: '../draussen.md' })).kind).toBe('never')
        expect((await effectGateDecision('write_file', { path: 'backups/neu.tar' })).kind).toBe('never')
    })
    it('send_file: Arbeitsbereich und Temp-Ordner (Screenshots) frei, sonst Code, Zugangsdaten nie', async () => {
        expect(await effectGateDecision('send_file', { path: join(workspace, 'notizen', 'einkauf.txt') })).toEqual({ kind: 'allow' })
        expect(await effectGateDecision('send_file', { path: join(tmpdir(), 'nova-screenshots', 'bild.png') })).toEqual({ kind: 'allow' })
        expect((await effectGateDecision('send_file', { path: join(homedir(), 'Dokumente-beispiel', 'bericht.pdf') })).kind).toBe('approval')
        expect((await effectGateDecision('send_file', { path: join(tmpdir(), 'nova_askpass_1.txt') })).kind).toBe('never')
        expect((await effectGateDecision('send_file', { path: join(workspace, '.env') })).kind).toBe('never')
        expect((await effectGateDecision('send_file', { path: join(tmpdir(), 'x', '.ssh', 'id_rsa') })).kind).toBe('never')
    })
    it('process_kill: immer Code; System, Xaventra selbst und Shell-Zeichen nie', async () => {
        expect(await effectGateDecision('process_kill', { target: '4242' })).toEqual({ kind: 'approval', detail: '4242' })
        expect(await effectGateDecision('process_kill', { target: 'beispiel', force: true })).toEqual({ kind: 'approval', detail: 'beispiel --force' })
        for (const target of ['1', String(process.pid), 'node', 'sshd', '1; rm -rf ~', 'x"&calc']) {
            expect((await effectGateDecision('process_kill', { target })).kind, target).toBe('never')
        }
    })
    it('mesh_deploy: immer Code, gebunden an user@host:port', async () => {
        expect(await effectGateDecision('mesh_deploy', { host: 'knoten.example' })).toEqual({ kind: 'approval', detail: 'root@knoten.example:22' })
    })
    it('ssh_command: wie run_command, Detail „<host>: <befehl>“', async () => {
        expect(await effectGateDecision('ssh_command', { host: 'knoten.example', command: 'uptime' })).toEqual({ kind: 'allow' })
        expect(await effectGateDecision('ssh_command', { host: 'knoten.example', command: 'reboot' })).toEqual({ kind: 'approval', detail: 'knoten.example: reboot' })
        expect((await effectGateDecision('ssh_command', { host: 'knoten.example', command: 'cat /home/x/.env' })).kind).toBe('never')
    })
})

describe('Freigabe: nur der Owner, nur mit Server-Code, nur für genau dieses Ziel', () => {
    it('ohne Code: Ablehnung nennt die exakte /freigabe-Zeile', async () => {
        const refusal = await effectGateRefusal('run_command', { ...owner, command: 'systemctl restart beispiel' })
        expect(String(refusal)).toContain('/freigabe run_command systemctl restart beispiel')
    })
    it('das Modell kann keinen Code bilden: erfundene Codes, true und Codes anderer Ziele zählen nicht', async () => {
        const otherTarget = issueSetupConfirmation(principal, toolApprovalTarget('run_command', 'systemctl restart anderes'))
        const otherTool = issueSetupConfirmation(principal, toolApprovalTarget('ssh_command', 'systemctl restart beispiel'))
        for (const confirm of ['ABCDEF123456', true, 'ja', 'freigegeben', otherTarget, otherTool]) {
            expect(await effectGateRefusal('run_command', { ...owner, command: 'systemctl restart beispiel', confirm }), String(confirm)).not.toBeNull()
        }
    })
    it('mit dem echten Code genau einmal; nicht für Nicht-Owner', async () => {
        const token = issueSetupConfirmation(principal, toolApprovalTarget('delete_file', 'notizen/alt'))
        expect(await effectGateRefusal('delete_file', { authorizationUserId: 'guest-1', channel: 'telegram', path: 'notizen/alt', confirm: token })).not.toBeNull()
        expect(await effectGateRefusal('delete_file', { ...owner, path: 'notizen/alt', confirm: token })).toBeNull()
        expect(await effectGateRefusal('delete_file', { ...owner, path: 'notizen/alt', confirm: token })).not.toBeNull()
    })
    it('Nie-Liste: ein Code für dasselbe Ziel hebt sie nicht auf', async () => {
        const token = issueSetupConfirmation(principal, toolApprovalTarget('run_command', 'rm -rf /'))
        const result: any = await effectGateRefusal('run_command', { ...owner, command: 'rm -rf /', confirm: token })
        expect(result).toMatchObject({ success: false, neverList: true })
    })
    it('Handler-Seite: ohne bestandene Schranke im Kontext wird geprüft, mit nur für genau dieses Werkzeug', async () => {
        expect(await effectGateForHandler('run_command', { command: 'systemctl restart beispiel' })).not.toBeNull()
        const passed = await withExecutionPolicyContext({ effectGate: { tool: 'run_command', passed: true } },
            () => effectGateForHandler('run_command', { command: 'systemctl restart beispiel' }))
        expect(passed).toBeNull()
        const otherTool = await withExecutionPolicyContext({ effectGate: { tool: 'run_command', passed: true } },
            () => effectGateForHandler('process_kill', { target: '4242' }))
        expect(otherTool).not.toBeNull()
    })
})

describe('Wächter: jedes Schranken-Werkzeug kann den Code durchreichen und prüft im Handler', () => {
    it('confirm-Parameter in der Laufzeit-Registry, Handler ruft effectGateForHandler', async () => {
        const { getToolRegistry } = await import('./complete-registry.js')
        const registry: any = getToolRegistry()
        for (const name of EFFECT_GATED_APPROVAL_TOOLS) {
            const tool = registry.get(name)
            expect(tool, name).toBeTruthy()
            expect(tool.parameters.some((parameter: any) => parameter.name === 'confirm'), name).toBe(true)
        }
        // The registry wraps handlers: read the definitions themselves.
        const mod: Record<string, unknown> = await import('./complete-registry.js')
        const definitions = Object.values(mod).filter(Array.isArray).flat()
            .filter((tool: any) => tool && typeof tool.name === 'string' && typeof tool.handler === 'function') as any[]
        for (const name of ['delete_file', 'write_file', 'run_command', 'process_kill', 'mesh_deploy', 'ssh_command']) {
            const definition = definitions.find(tool => tool.name === name)
            expect(definition, name).toBeTruthy()
            expect(String(definition.handler), name).toContain('effectGateForHandler')
        }
        const { executeSendFile } = await import('./send-file-tool.js')
        expect(String(executeSendFile)).toContain('effectGateForHandler')
    })
})
