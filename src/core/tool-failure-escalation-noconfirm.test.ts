import { describe, expect, it } from 'vitest'
import { guardNoChangeClaim, withProvenResults } from './tool-failure-escalation.js'

// Paket A (Kern-Analyse 21.12.2026, 03 · E2): guardNoChangeClaim only knew tools with a `confirm` parameter. A proven
// run_command / ssh_command / write_file / hand-over followed by a failing step still answered „keine Änderung“.
const ESCALATION = 'Die Aktion ist nicht gelungen. Ich habe die Ursache intern zur Prüfung vorgemerkt; es wurde keine Änderung ausgeführt.'
const tools = [
    { name: 'run_command', parameters: [{ name: 'command' }] },
    { name: 'ssh_command', parameters: [{ name: 'host' }, { name: 'command' }] },
    { name: 'write_file', parameters: [{ name: 'path' }, { name: 'content' }] },
    { name: 'printer_info', parameters: [] },
]

describe('no "keine Änderung" after a proven effect of a tool without confirm', () => {
    for (const [toolName, params, result] of [
        ['run_command', { command: 'systemctl restart demo' }, 'Befehl ausgeführt (exit 0)'],
        ['ssh_command', { host: 'host.example.com', command: 'touch /tmp/x' }, 'exit 0'],
        ['write_file', { path: 'notes/demo.txt', content: 'x' }, 'Datei geschrieben: notes/demo.txt'],
        ['mesh_delegate', { node_id: 'knoten-b', task: 'df -h' }, 'Ergebnis von knoten-b:\n/dev/sda1 40%'],
    ] as const) {
        it(`${toolName} succeeded, a later step failed`, () => {
            const text = guardNoChangeClaim(ESCALATION, [
                { toolName, params, success: true, result },
                { toolName: 'printer_info', params: {}, success: false, result: 'Drucker nicht konfiguriert' },
            ], tools)
            expect(text).not.toMatch(/keine Änderung|Geändert wurde nichts/)
            expect(text).toMatch(/^Erledigt: /)
        })
    }

    it('a failed effect tool keeps the claim', () => {
        expect(guardNoChangeClaim(ESCALATION, [{ toolName: 'run_command', params: {}, success: false, result: '❌ exit 1' }], tools)).toBe(ESCALATION)
    })

    it('a hand-over result is named once, not again as "Erledigt"', () => {
        const text = withProvenResults('Ich habe angehalten.', [
            { toolName: 'mesh_delegate', params: { node_id: 'knoten-b' }, success: true, result: 'Ergebnis von knoten-b:\nuptime 3 days' },
        ], tools)
        expect(text).toContain('uptime 3 days')
        expect(text).not.toContain('Erledigt:')
    })
})
