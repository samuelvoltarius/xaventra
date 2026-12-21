import { describe, expect, it } from 'vitest'
import { honestNoToolResponse } from './action-intent.js'
import { NO_EVIDENCE_NOTE, SKILL_PROPOSAL_REPLY, appendNote, evidenceGateReply, runOutcomeOf } from './reply-evidence-gate.js'

const base = { fulfilled: false, skillProposalCreated: false, successful: [], failed: [], error: false }
const none = { requiresTool: false, kind: 'none' as const }
const action = { requiresTool: true, kind: 'generic-action' as const }

describe('evidence gate: patterns append a note, they never replace an answer (Paket A)', () => {
    it.each([
        'Mir geht es gut, danke! Ich habe gerade alles erledigt, was anstand. Und dir?',
        'Klar, ich bin wach. Die Woche ist jetzt fertig geplant, wenn du willst.',
        'Gern geschehen!',
    ])('a chat answer stays first: %s', text => {
        const reply = evidenceGateReply({ ...base, content: text, intent: none })
        expect(reply.startsWith(text)).toBe(true)
        expect(reply).not.toMatch(/nicht hinbekommen|nichts verändert/)
    })

    it('an action order answered without a tool keeps the answer and gets one note', () => {
        const reply = evidenceGateReply({ ...base, content: 'Hier ein Vorschlag: Spaghetti mit Tomaten.', intent: action })
        expect(reply).toBe(`Hier ein Vorschlag: Spaghetti mit Tomaten.\n\n${NO_EVIDENCE_NOTE}`)
    })

    it('only an empty answer is replaced', () => {
        expect(evidenceGateReply({ ...base, content: '  ', intent: action })).toBe(honestNoToolResponse('generic-action'))
        expect(evidenceGateReply({ ...base, content: '', intent: action, skillProposalCreated: true })).toBe(SKILL_PROPOSAL_REPLY)
        expect(evidenceGateReply({ ...base, content: '', intent: action, failed: [{ toolName: 'run_command', result: '❌ exit 1' }] }))
            .toBe('Die Aktion wurde versucht, ist aber fehlgeschlagen:\n❌ exit 1')
    })

    it('a failed tool is named below the model answer', () => {
        const reply = evidenceGateReply({ ...base, content: 'Das hat leider nicht geklappt, der Dienst antwortet nicht.', intent: action,
            failed: [{ toolName: 'hass_turn_on', result: 'Fehler: Home Assistant nicht erreichbar\nDetails …' }] })
        expect(reply.startsWith('Das hat leider nicht geklappt')).toBe(true)
        expect(reply).toContain('hass_turn_on ist fehlgeschlagen')
        expect(reply).toContain('Home Assistant nicht erreichbar')
    })

    it('a completion claim refuted by failed tools (none succeeded) is not delivered as fact', () => {
        const reply = evidenceGateReply({ ...base, content: 'Ja, die Aufnahme vom Lab wurde erstellt.', intent: none,
            failed: [{ toolName: 'mesh_screenshot', result: 'node capture returned no image' }] })
        expect(reply).not.toMatch(/wurde erstellt/)
        expect(reply).toMatch(/^Die Aktion wurde versucht, ist aber fehlgeschlagen/)
        // the same claim after a proven success stays
        expect(evidenceGateReply({ ...base, content: 'Datei wurde erstellt.', intent: none,
            successful: [{ toolName: 'write_file' }], failed: [{ toolName: 'printer_info' }] })).toBe('Datei wurde erstellt.')
    })

    it("the runner's own failure sentence stays first (it is no completion claim)", () => {
        const escalation = 'Die Aktion ist nicht gelungen. Ich habe die Ursache intern zur Prüfung vorgemerkt; es wurde keine Änderung ausgeführt.'
        const reply = evidenceGateReply({ ...base, content: escalation, intent: action, failed: [{ toolName: 'cluster_test_pod', result: '❌ ungültig' }] })
        expect(reply.startsWith(escalation)).toBe(true)
    })

    it('a fulfilled order passes unchanged', () => {
        expect(evidenceGateReply({ ...base, content: 'Licht ist an.', intent: action, fulfilled: true, successful: [{ toolName: 'hass_turn_on' }] })).toBe('Licht ist an.')
    })

    it('no second note after an honest sentence an earlier stage appended', () => {
        const text = 'Ich rufe kurz ab …\n\nDas konnte ich gerade nicht nachsehen. Magst du es noch einmal versuchen?'
        expect(evidenceGateReply({ ...base, content: text, intent: action })).toBe(text)
    })

    it('appendNote adds a note once', () => {
        expect(appendNote(appendNote('A', 'N'), 'N')).toBe('A\n\nN')
    })
})

describe('run outcome from structure, never from text (Paket A)', () => {
    const run = { error: false, awaitingApproval: false, incomplete: false, requiresTool: false, fulfilled: false, successful: [], failed: [] }
    it('a chat turn without tools is ok', () => expect(runOutcomeOf(run)).toBe('ok'))
    it('a proven effect followed by a failure or a stop is partial, never failed', () => {
        expect(runOutcomeOf({ ...run, requiresTool: true, fulfilled: true, successful: [{ toolName: 'hass_turn_on' }], failed: [{ toolName: 'printer_info' }] })).toBe('partial')
        expect(runOutcomeOf({ ...run, incomplete: true, successful: [{ toolName: 'cluster_test_pod' }] })).toBe('partial')
        expect(runOutcomeOf({ ...run, error: true, successful: [{ toolName: 'run_command' }] })).toBe('partial')
    })
    it('an order whose only tool failed is failed', () => {
        expect(runOutcomeOf({ ...run, requiresTool: true, failed: [{ toolName: 'mesh_delegate' }] })).toBe('failed')
    })
    it('a stop after self-inspection only is failed (no result of the task)', () => {
        expect(runOutcomeOf({ ...run, incomplete: true, successful: [{ toolName: 'nova_capabilities' }, { toolName: 'nova_introspect' }] })).toBe('failed')
    })
    it('an order answered without any tool is unknown, a pending approval is asked', () => {
        expect(runOutcomeOf({ ...run, requiresTool: true })).toBe('unknown')
        expect(runOutcomeOf({ ...run, requiresTool: true, awaitingApproval: true })).toBe('asked')
    })
})
