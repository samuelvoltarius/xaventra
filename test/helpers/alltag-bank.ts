/**
 * Läufer der Alltags-Testbank (Paket C, Mindestweg).
 *
 * Unterschied zum E2E-Harness (`e2e-harness.ts`): dort ruft der Test den Daemon-Eingang direkt auf
 * und sammelt die Antworten über einen Rückruf. Hier geht jede Nachricht den Weg wie live:
 *
 *   Bot-API-Update → echter TelegramAdapter (`onRawMessage`, Eingangs-Persistenz, Freigabeliste,
 *   Warteschlange je Chat) → `daemon-channels.ts` `startTelegram`-Verdrahtung (Duplikat-Sperre,
 *   Lease-Prüfung, Statuskarte) → Daemon-Eingang → Pipeline → Runner → Werkzeuge
 *   → `TelegramPresentationSession.deliver` → `adapter.send` → Bot-API-Attrappe.
 *
 * Gefälscht sind nur: das Modell (`ScriptedModel` des Harness), die Bot-API-Bibliothek
 * (`telegram-bot-attrappe.ts`, per `vi.mock('node-telegram-bot-api')` im Test), die Lease-Antwort
 * (dieser Prozess ist der Main, per `vi.mock` auf `mesh/leader-election`) und die Welt
 * (`alltag-welt.ts`: HA über die Netz-Routen, Mesh-Knoten per `vi.mock` auf den Mesh-Transport).
 * Netz nach außen ist geschlossen (Harness).
 */
import { createE2EHarness, OWNER_TELEGRAM_ID, rawOrCatalogLeak, type E2EHarness, type LlmCall, type ScriptStep } from './e2e-harness.js'
import { AlltagWelt, HA_CONFIG, setzeWelt } from './alltag-welt.js'
import { letzteBotAttrappe, vergissBotAttrappen, type BotNachricht, type FakeTelegramBot } from './telegram-bot-attrappe.js'

const TEST_SWITCHES = ['NOVA_NO_SIDE_EFFECTS', 'NOVA_TEST_MODE', 'VITEST', 'NODE_ENV']
const BOT_TOKEN = '1:' + 'x'.repeat(20)

/** Was das Telefon nach dem Zug zeigt. */
export interface AlltagZug {
    /** Alle Bot-Nachrichten dieses Zuges (auch gelöschte). */
    nachrichten: BotNachricht[]
    /** Nicht gelöschte Antworten ohne Statuskarte, in letzter Fassung. */
    antworten: string[]
    /** Alle Antworten als ein Text (für Prüfungen). */
    text: string
    /** Statuskarten dieses Zuges, die stehen geblieben sind. */
    karten: BotNachricht[]
    /** Eine stehengebliebene Karte zeigt ❌. */
    karteRot: boolean
    executedTools: string[]
    /** Modellaufrufe dieses Zuges (alle) bzw. die des Agentenlaufs. */
    calls: LlmCall[]
    rounds: LlmCall[]
    logs: string[]
    durationMs: number
    /** Fehler, die der Adapter beim Verarbeiten protokolliert hat. */
    fehler: string[]
}

export interface SchreibOptionen {
    from?: string
    /** Dasselbe Update n-mal zustellen (Telegram-Wiederholung). */
    wiederhole?: number
    fallback?: string
    timeoutMs?: number
}

export interface AlltagBank {
    h: E2EHarness
    welt: AlltagWelt
    bot: FakeTelegramBot
    adapter: any
    /** Ausgeführte Werkzeuge über alle Züge dieser Bank (für den Bericht). */
    spur: string[]
    /** Letzte sichtbare Antwort über alle Züge (für den Bericht). */
    letzteAntwort: string
    schreibe(text: string, script?: ScriptStep[], opts?: SchreibOptionen): Promise<AlltagZug>
    close(): Promise<void>
}

export interface BankOptionen {
    welt?: AlltagWelt
    /** Besitzerprofil bindet den Akku-Sensor an das Fahrzeug (fester Lese-Weg). */
    akkuGebunden?: boolean
    config?: Record<string, unknown>
}

let updateCounter = 5000
let messageCounter = 100

/** Ersatz- und Fehlertexte, die nach erreichtem Ziel nie erscheinen dürfen. */
export const ERSATZTEXTE: RegExp[] = [
    /Die Aktion ist nicht gelungen/i,
    /keine Änderung/i,
    /\bAbgebrochen\b/i,
    /nicht hinbekommen/i,
    /noch nicht (?:ganz |vollständig )?(?:fertig|ausgewertet|abgeschlossen)/i,
    /nicht als abgeschlossen bestätigen/i,
    /Werkzeugaufrufen|Arbeitsschritten angehalten/i,
]

export function ersatztextIn(text: string): string | undefined {
    const hit = ERSATZTEXTE.find(pattern => pattern.test(text)) || rawOrCatalogLeak(text)
    return hit ? String(hit) : undefined
}

/** Alle Prozentwerte im Text (z. B. „63 %“, „63%“). */
export function prozentwerte(text: string): number[] {
    return [...text.matchAll(/(\d{1,3}(?:[.,]\d+)?)\s*%/g)].map(match => Number(match[1].replace(',', '.')))
}

function warte(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)) }

export async function createAlltagBank(opts: BankOptionen = {}): Promise<AlltagBank> {
    const welt = opts.welt || new AlltagWelt()
    setzeWelt(welt)
    vergissBotAttrappen()
    const h = await createE2EHarness({
        // Einzelrechner: die echte Lease-Wahl vergibt Main und Telegram an diesen Prozess (kein Koordinator).
        config: { ...HA_CONFIG, mesh: { mode: 'standalone' }, ...(opts.config || {}) },
        routes: welt.routen(),
        seed: root => welt.bereiteVor(root, { akkuGebunden: opts.akkuGebunden }),
    })
    // Der echte Kanalstart statt des Rekorder-Adapters des Harness.
    h.state.channels.telegram = null
    // daemon.ts meldet die Laufzeit nach dem Start bereit; erst dann verarbeitet der Kanal Eingänge.
    ;(await h.module('core/runtime-readiness.js')).markRuntimeReady()
    h.state.runtimeReady = true
    const { startTelegram } = await h.module('core/daemon-channels.js')
    await startTelegram({ enabled: true, token: BOT_TOKEN, allowFrom: [OWNER_TELEGRAM_ID] }, h.entry, h.state)
    const adapter = h.state.channels.telegram
    const bot = letzteBotAttrappe()
    if (!adapter || !bot) throw new Error('Alltags-Bank: Telegram-Kanal ist nicht gestartet (Adapter oder Bot-API-Attrappe fehlt)')

    /** Wartet, bis jede Nachricht der Chat-Warteschlange des Adapters fertig ist. Die Map selbst leert
     *  sich nicht verlässlich (`enqueueMessage` vergleicht mit dem falschen Promise), daher zählen die
     *  Promises: erst wenn eine Runde ohne neue Einträge endet, ist der Zug fertig. */
    async function leerlauf(timeoutMs: number): Promise<void> {
        const queue: Map<string, Promise<unknown>> = adapter.messageQueue
        const deadline = Date.now() + timeoutMs
        await warte(20)
        for (;;) {
            const pending = [...queue.values()]
            const rest = deadline - Date.now()
            if (rest <= 0) throw new Error(`Alltags-Bank: Zug nach ${timeoutMs} ms nicht fertig`)
            let timer: ReturnType<typeof setTimeout> | undefined
            const done = await Promise.race([
                Promise.allSettled(pending).then(() => true),
                new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), rest) }),
            ])
            clearTimeout(timer)
            if (!done) throw new Error(`Alltags-Bank: Zug nach ${timeoutMs} ms nicht fertig`)
            // Nachlauf: Karte löschen/abschließen und Folgeeinträge derselben Runde.
            await warte(150)
            const now = [...queue.values()]
            if (now.length === pending.length && now.every((item, index) => item === pending[index])) return
        }
    }

    async function schreibe(text: string, script: ScriptStep[] = [], o: SchreibOptionen = {}): Promise<AlltagZug> {
        const from = o.from || OWNER_TELEGRAM_ID
        h.model.load(text, script, o.fallback)
        const startCalls = h.model.calls.length
        const startNachrichten = bot.nachrichten.length
        const logs: string[] = []
        const original = { log: console.log, debug: console.debug, warn: console.warn, info: console.info, error: console.error }
        const capture = (kind: keyof typeof original) => (...args: any[]) => {
            logs.push(args.map(arg => typeof arg === 'string' ? arg : (() => { try { return JSON.stringify(arg) } catch { return String(arg) } })()).join(' '))
            if (process.env.E2E_VERBOSE === '1') original[kind](...args)
        }
        console.log = capture('log'); console.debug = capture('debug'); console.warn = capture('warn'); console.info = capture('info'); console.error = capture('error')
        // Produktionsprofil während des Zuges (wie das Harness): die Testmodus-Schalter sind aus.
        const switches: Record<string, string | undefined> = {}
        for (const key of TEST_SWITCHES) { switches[key] = process.env[key]; delete process.env[key] }
        const started = Date.now()
        const update = {
            update_id: ++updateCounter,
            message: {
                message_id: ++messageCounter, date: Math.floor(Date.now() / 1000), text,
                chat: { id: Number(from), type: 'private' }, from: { id: Number(from), is_bot: false, first_name: 'Max' },
            },
        }
        try {
            for (let i = 0; i < Math.max(1, o.wiederhole || 1); i++) bot.processUpdate(structuredClone(update))
            await leerlauf(o.timeoutMs ?? Number(process.env.ALLTAG_ZUG_TIMEOUT_MS || 150_000))
        } finally {
            for (const [key, value] of Object.entries(switches)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
            Object.assign(console, original)
        }
        const nachrichten = bot.nachrichten.slice(startNachrichten)
        const sichtbar = nachrichten.filter(item => !item.geloescht)
        const antworten = sichtbar.filter(item => !item.karte).map(item => item.aktuell)
        const karten = sichtbar.filter(item => item.karte)
        const calls = h.model.calls.slice(startCalls)
        const executedTools = logs.flatMap(line => { const match = line.match(/^\[Nova Agent\] Tool call: ([A-Za-z0-9_.-]+)/); return match ? [match[1]] : [] })
        result.spur.push(...executedTools)
        if (antworten.length) result.letzteAntwort = antworten.join(' / ')
        return {
            nachrichten, antworten, text: antworten.join('\n\n'), karten,
            karteRot: karten.some(item => /^❌/u.test(item.aktuell.trim())),
            executedTools,
            calls, rounds: calls.filter(call => call.scripted), logs, durationMs: Date.now() - started,
            fehler: logs.filter(line => /messageHandler threw|Control command failed/.test(line)),
        }
    }

    const result: AlltagBank = {
        h, welt, bot, adapter, schreibe, spur: [], letzteAntwort: '',
        async close() {
            try { await adapter.disconnect?.() } catch { /* best effort */ }
            await h.close()
            setzeWelt(undefined)
            vergissBotAttrappen()
        },
    }
    return result
}
