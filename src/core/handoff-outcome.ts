/**
 * Paket A (Kern-Analyse 21.12.2026, 03 · P2/D4/D5): a hand-over to a subagent or a node only counts as a success when
 * its result has the shape of a delivered result. Before, every string without a leading „❌“/„Fehler“ was a success,
 * so „⚠️ Der Knoten ns1 hat in 60 s kein Ergebnis geliefert“, „… ist nicht erreichbar“ and „kam noch kein Ergebnis“
 * were booked as verified evidence: the run said „erledigt“, the repeat brake never counted them and the model handed
 * the same task over again (three times to ns1).
 *
 * Decided by a positive shape, never by failure words: a structured result is judged by its `status` field; the
 * string results of `spawn_subagent`/`mesh_delegate` are successes only as „✅ Subagent … fertig (…):“ /
 * „Ergebnis von <Knoten>:“ (`handoffResultText`) or as a bare accepted hand-over without a waiting tail.
 */
import { handoffResultText } from '../mesh/peer-refusal.js'

export const HANDOFF_TOOLS: ReadonlySet<string> = new Set(['spawn_subagent', 'mesh_delegate'])

const COMPLETED_STATUS = new Set(['completed', 'done', 'ok', 'success'])

/** The first line `spawn_subagent` puts in front for `mesh_node: "auto"` („Knoten: … (Grund)“). */
function withoutPlacement(text: string): string {
    return text.replace(/^Knoten: [^\n]*\n/u, '')
}

/** True when a hand-over result proves a delivered (or, for `mesh_delegate` without waiting, an accepted) result. */
export function handoffSucceeded(toolName: string, result: unknown): boolean {
    if (result && typeof result === 'object') {
        const value = result as Record<string, unknown>
        if (value.success === false || value.error) return false
        if (typeof value.status === 'string') return COMPLETED_STATUS.has(value.status.toLowerCase())
        return value.success === true
    }
    const text = withoutPlacement(String(result ?? '').trim())
    if (!text) return false
    if (handoffResultText(text) !== null) return true
    // mesh_delegate with wait_seconds 0: „An Knoten übergeben.\nID: …\nStatus: pending“ is an accepted hand-over.
    // The waited-in-vain variant carries a second paragraph („Nach N s kam noch kein Ergebnis …“) and is no result.
    return toolName === 'mesh_delegate' && text.startsWith('An Knoten übergeben.') && !text.includes('\n\n')
}
