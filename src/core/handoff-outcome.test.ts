import { describe, expect, it } from 'vitest'
import { validateToolOutcome } from './result-validator.js'
import { handoffSucceeded } from './handoff-outcome.js'

// Paket A (Kern-Analyse 21.12.2026): the exact result shapes of the spawn_subagent / mesh_delegate handlers.
// Before, every one of the failure strings below was booked as a verified success (the triple hand-over).
const failed = {
    spawn_subagent: [
        '⚠️ Der Knoten knoten-b hat in 60 s kein Ergebnis geliefert; die Aufgabe dort ist abgebrochen. Sag das dem Nutzer in einem Satz.',
        '⚠️ Der Knoten knoten-b ist nicht erreichbar (unreachable: no route). Sag das dem Nutzer in einem Satz.',
        '⚠️ Subagent ab12cd34: timeout — Hard abort',
        'Subagent-Fehler: Error: boom',
        'Knoten: knoten-b (GPU frei)\n⚠️ Der Knoten knoten-b hat in 60 s kein Ergebnis geliefert; die Aufgabe dort ist abgebrochen.',
    ],
    mesh_delegate: [
        'An Knoten übergeben.\nID: t-1\nKnoten: knoten-b\nStatus: pending\nTransport: direct\n\nNach 60 s kam noch kein Ergebnis von knoten-b (ID t-1). Die Aufgabe läuft dort eventuell weiter; das Ergebnis ist nicht bestätigt.',
        '⛔ Übergabe an knoten-b abgelehnt: er kennt den Schlüssel dieses Knotens nicht.',
    ],
}

describe('hand-over results (Paket A)', () => {
    it('a hand-over without a delivered result is a failure, not evidence', () => {
        for (const [tool, results] of Object.entries(failed)) {
            for (const result of results) {
                expect(validateToolOutcome(tool, result).success, `${tool}: ${result.slice(0, 50)}`).toBe(false)
            }
        }
        expect(validateToolOutcome('mesh_delegate', { success: false, error: 'Knoten knoten-b nicht erreichbar (timeout) — nicht übergeben.' }).success).toBe(false)
    })

    it('a delivered result stays a success', () => {
        expect(validateToolOutcome('spawn_subagent', '✅ Subagent ab12cd34 fertig (812ms):\nuptime 3 days').success).toBe(true)
        expect(validateToolOutcome('spawn_subagent', 'Knoten: knoten-b (GPU frei)\n✅ Subagent ab12cd34 fertig (812ms):\nok').success).toBe(true)
        expect(validateToolOutcome('mesh_delegate', 'Ergebnis von knoten-b:\n/dev/sda1 40% belegt').success).toBe(true)
        // without waiting the accepted hand-over is the whole result of the call
        expect(validateToolOutcome('mesh_delegate', 'An Knoten übergeben.\nID: t-2\nKnoten: knoten-b\nStatus: pending\nTransport: direct').success).toBe(true)
    })

    it('a structured result is judged by its status field, not by words', () => {
        expect(handoffSucceeded('spawn_subagent', { status: 'completed', output: 'ok' })).toBe(true)
        expect(handoffSucceeded('spawn_subagent', { status: 'timeout', output: 'fertig' })).toBe(false)
        expect(handoffSucceeded('mesh_delegate', { status: 'pending' })).toBe(false)
    })

    it('other tools keep their own rules', () => {
        expect(validateToolOutcome('run_command', '⚠️ Hinweis: Ausgabe gekürzt\nok').success).toBe(true)
    })
})
