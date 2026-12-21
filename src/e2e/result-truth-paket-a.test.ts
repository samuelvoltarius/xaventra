/**
 * Paket A „Ergebnis-Wahrheit“ (Kern-Analyse 21.12.2026, 01 · P1, 03 · E4/E6). Through the real Telegram entry:
 *  - a chat answer that happens to say „ich habe gerade … erledigt“ was swapped for „Das habe ich gerade nicht
 *    hinbekommen und nichts verändert“ (regex on the answer text) — the answer now stays;
 *  - the status card decided ✅/❌ from the opening words of the reply: a proven success whose answer starts with
 *    „⚠️“ closed as „❌ Abgebrochen“. The card now follows the run status the pipeline reports.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createE2EHarness, OWNER_TELEGRAM_ID, type E2EHarness } from '../../test/helpers/e2e-harness.js'
import type { RunOutcome } from '../core/reply-evidence-gate.js'

const T = 120_000
let h: E2EHarness | undefined
afterEach(async () => { await h?.close(); h = undefined })

const OWNER = OWNER_TELEGRAM_ID

async function telegramWithOutcome(text: string, script: any[]): Promise<{ final: string; outcome: RunOutcome | null; error: unknown }> {
    let outcome: RunOutcome | null = null
    const result = await h!.send('Telegram', OWNER, text, script, {
        messageContext: { chatId: OWNER, onRunOutcome: (value: RunOutcome) => { outcome = value } },
    } as any)
    if (process.env.PAKET_A_DUMP) (await import('node:fs')).writeFileSync(process.env.PAKET_A_DUMP, result.logs.join('\n'))
    return { final: result.final, outcome, error: result.error }
}

/** The real TelegramPresentationSession with a fake adapter: what stands in the chat afterwards. */
async function chatAfter(answer: string, outcome: RunOutcome | null): Promise<string[]> {
    const { TelegramPresentationSession } = await import('../channels/telegram-presentation.js')
    const sent: string[] = []
    let card: string | null = null
    const adapter = {
        send: async (msg: any) => { sent.push(String(msg?.content ?? '')) },
        sendProgress: async (_chatId: string, text: string) => { card = String(text); return 42 },
        editMessage: async (_chatId: string, _id: number, text: string) => { card = String(text) },
        deleteMessage: async () => { card = null },
    }
    const session = new TelegramPresentationSession(adapter as any, OWNER, { statusCard: true, minEditIntervalMs: 0 })
    await session.deliver('⚙️ Schritt 1/2: get_current_time')
    if (outcome) session.setRunOutcome(outcome)
    await session.deliver(answer)
    await session.clearProgress()
    return card === null ? sent : [card, ...sent]
}

describe('Paket A: a chat answer is never turned into a failure text', () => {
    it('"wie geht\'s dir?" keeps the model answer although it says "ich habe gerade … erledigt"', async () => {
        h = await createE2EHarness({})
        const reply = 'Mir geht es gut, danke! Ich habe gerade alles erledigt, was heute anstand. Und wie geht es dir?'
        const result = await telegramWithOutcome("wie geht's dir?", [{ text: reply }])
        expect(result.error).toBeUndefined()
        expect(result.final.startsWith(reply)).toBe(true)
        expect(result.final).not.toMatch(/nicht hinbekommen|nichts verändert/)
        expect(result.outcome).toBe('ok')
        // the card follows the status: no ❌ in the chat
        expect((await chatAfter(result.final, result.outcome)).some(text => /Abgebrochen/.test(text))).toBe(false)
    }, T)
})

describe('Paket A: the Telegram card follows the run status, not the opening words', () => {
    it('a proven success whose answer starts with ⚠️ is no "❌ Abgebrochen"', async () => {
        h = await createE2EHarness({})
        const result = await telegramWithOutcome('test', [
            { tool: 'get_current_time', args: {} },
            { text: '⚠️ Achtung, es ist schon spät: 23:59 Uhr. Test angekommen.' },
        ])
        expect(result.error).toBeUndefined()
        expect(result.outcome, `${result.final}\n${(result as any).debug}`).toBe('ok')
        const chat = await chatAfter(result.final, result.outcome)
        expect(chat.some(text => /Abgebrochen/.test(text))).toBe(false)
        expect(chat.filter(text => text.includes('23:59'))).toHaveLength(1)
    }, T)

    it('a failed run closes the card as ❌ even when its sentence is in no list of failure openings', async () => {
        const chat = await chatAfter('Diese Aktion wurde durch die Richtlinie gesperrt.', 'failed')
        expect(chat.some(text => /^❌ Abgebrochen · \d+ s$/.test(text))).toBe(true)
    })

    it('without a status the text stays the fallback', async () => {
        expect((await chatAfter('Die Aktion ist nicht gelungen. Ursache vorgemerkt.', null)).some(text => /^❌ Abgebrochen/.test(text))).toBe(true)
        expect((await chatAfter('Es ist 12:00 Uhr.', null)).some(text => /Abgebrochen/.test(text))).toBe(false)
    })
})
