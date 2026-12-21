/**
 * Paket A (Kern-Analyse 21.12.2026, 01 · P1 / 03 · E4–E6): the evidence gate after the runner.
 *
 * Before, the pipeline decided success from the answer TEXT and replaced a good model answer with a canned failure
 * sentence: „wie geht's dir?“ → „Das habe ich gerade nicht hinbekommen …“ (an ordinary sentence matched
 * `responseClaimsCompletedAction`), and a regex on the user's text (`detectActionIntent`) turned a correct text answer
 * into an error. Two rules now:
 *  1. Text patterns may only APPEND a short note; a non-empty model answer is never replaced. A canned sentence only
 *     stands in for an EMPTY answer — or for a claimed completion that the structure refutes (tools failed, none
 *     succeeded), which a chat turn or a run with a proven success can never be.
 *  2. Success and failure of the run are a status derived from the tool executions (`runOutcomeOf`), handed to the
 *     channel (Telegram card) — not guessed from the opening of the reply.
 */
import { honestNoToolResponse, responseClaimsCompletedAction, toolProvidesActionEvidence, type ActionIntent } from './action-intent.js'
import { ANNOUNCED_BUT_NOT_DONE_REPLY, SCREEN_ONLY_ACTION_REPLY, UNVERIFIED_NOTE } from './unverified-claims.js'
import { claimsNoChange } from './tool-failure-escalation.js'

/** Lifecycle status of one answered run. `failed` is the only one the Telegram card shows as ❌. */
export type RunOutcome = 'ok' | 'partial' | 'failed' | 'unknown' | 'asked'

type Execution = { toolName?: string; name?: string; success?: boolean; result?: unknown }

export const NO_EVIDENCE_NOTE = '⚠️ Hinweis: Dafür lief in diesem Durchgang kein Werkzeug — nichts davon ist ausgeführt oder nachgeprüft.'
export const SKILL_PROPOSAL_NOTE = '⚠️ Hinweis: Es liegt nur ein Skill-Vorschlag vor (wartet auf deine Freigabe); die Aktion selbst ist noch nicht ausgeführt.'
export const SKILL_PROPOSAL_REPLY = 'Ich habe selbst einen konkreten Skill-Vorschlag erstellt. Er wartet gemäß PATCH_GATE auf deine Freigabe; die angeforderte Aktion ist noch nicht ausgeführt.'

/** The one way a pattern may touch an answer: a note below it, once. An empty answer gets the note alone. */
export function appendNote(content: string, note: string): string {
    const text = String(content ?? '').trim()
    if (!text) return note
    if (text.includes(note)) return text
    return `${text}\n\n${note}`
}

function failureNote(failed: ReadonlyArray<Execution>): string {
    const last = failed.at(-1)
    const name = String(last?.toolName || last?.name || 'Ein Werkzeug')
    const line = String(typeof last?.result === 'string' ? last.result : (last?.result as any)?.error ?? '')
        .split(/\r?\n/).map(value => value.trim()).find(Boolean)?.slice(0, 200) || ''
    return `⚠️ Hinweis: ${name} ist fehlgeschlagen${line ? ` („${line.replace(/[„“]/g, '"')}“)` : ''} — die verlangte Aktion ist nicht belegt.`
}

export interface EvidenceGateInput {
    /** The answer after the runner (model text or the runner's own sentence). */
    content: string
    intent: Pick<ActionIntent, 'requiresTool' | 'kind'>
    /** At least one tool of this run fulfilled the order (kernel `fulfilled`, or a fulfilling successful tool). */
    fulfilled: boolean
    skillProposalCreated: boolean
    successful: ReadonlyArray<Execution>
    failed: ReadonlyArray<Execution>
    error: boolean
}

/**
 * The evidence gate of message-pipeline.ts (formerly an if/else chain that replaced the answer). Returns the reply
 * to deliver: the model answer itself, the answer plus one note, or — only for an empty answer — a canned sentence.
 */
export function evidenceGateReply(input: EvidenceGateInput): string {
    const content = String(input.content ?? '')
    const empty = !content.trim()
    const { intent } = input
    // The one case a pattern still decides: the answer claims a completed action while the structure contradicts it —
    // tools ran and failed, none succeeded (2.90.2: captured:false, „die Aufnahme wurde erstellt“). A chat turn has no
    // failed tool and a proven success never gets here, so neither can become a failure text.
    const provenSuccess = input.successful.some(item => toolProvidesActionEvidence(String(item.toolName || item.name || '')))
    // A text that itself says nothing changed (the runner's escalation: „Ich habe die Ursache vorgemerkt; es wurde keine
    // Änderung ausgeführt“) is no completion claim, although the claim pattern matches it.
    if (!empty && !input.fulfilled && input.failed.length > 0 && !provenSuccess
        && responseClaimsCompletedAction(content) && !claimsNoChange(content)) {
        const failure = String(input.failed.at(-1)?.result || '').trim().slice(0, 700)
        return failure ? `Die Aktion wurde versucht, ist aber fehlgeschlagen:\n${failure}` : honestNoToolResponse(intent.kind)
    }
    if (intent.requiresTool && !input.fulfilled && input.skillProposalCreated) {
        if (empty) return SKILL_PROPOSAL_REPLY
        return responseClaimsCompletedAction(content) ? appendNote(content, SKILL_PROPOSAL_NOTE) : content
    }
    if (intent.requiresTool && !input.fulfilled && input.failed.length > 0) {
        if (empty) {
            const failure = String(input.failed.at(-1)?.result || '').trim().slice(0, 700)
            return failure ? `Die Aktion wurde versucht, ist aber fehlgeschlagen:\n${failure}` : honestNoToolResponse(intent.kind)
        }
        return appendNote(content, failureNote(input.failed))
    }
    // An earlier stage (announcement, observation-only, unverified claim) already appended its honest sentence.
    const alreadyNoted = [ANNOUNCED_BUT_NOT_DONE_REPLY, SCREEN_ONLY_ACTION_REPLY, UNVERIFIED_NOTE].some(note => content.includes(note))
    if (intent.requiresTool && !input.fulfilled && !input.error) {
        if (empty) return honestNoToolResponse(intent.kind)
        return alreadyNoted ? content : appendNote(content, NO_EVIDENCE_NOTE)
    }
    if (!input.fulfilled && !empty && !alreadyNoted && responseClaimsCompletedAction(content)
        // 2.90.2: without an action intent a successful observation (capture, screenshot) is evidence for a claim about it.
        && !(intent.kind === 'none' && input.successful.some(item => toolProvidesActionEvidence(String(item.toolName || item.name || ''))))) {
        return appendNote(content, NO_EVIDENCE_NOTE)
    }
    return content
}

export interface RunOutcomeInput {
    error: boolean
    awaitingApproval: boolean
    incomplete: boolean
    requiresTool: boolean
    fulfilled: boolean
    successful: ReadonlyArray<Execution>
    failed: ReadonlyArray<Execution>
    /** The kernel's verdict for this run, when it gave one. */
    validationSuccess?: boolean
}

/**
 * Status of a run from structure only — never from the reply text. A proven success is never `failed`:
 * successes next to failures or a stop are `partial`.
 */
export function runOutcomeOf(input: RunOutcomeInput): RunOutcome {
    // Self-inspection and capability lookups are no result of the task (nova_capabilities 3× and a limit stay ❌).
    const proven = input.successful.some(item => toolProvidesActionEvidence(String(item.toolName || item.name || '')))
    if (input.awaitingApproval) return 'asked'
    if (input.error) return proven ? 'partial' : 'failed'
    if (input.incomplete) return proven ? 'partial' : 'failed'
    if (input.requiresTool && !input.fulfilled) {
        if (input.failed.length) return proven ? 'partial' : 'failed'
        return 'unknown'
    }
    if (input.failed.length && proven) return 'partial'
    if (input.failed.length && input.validationSuccess === false) return 'failed'
    return 'ok'
}
