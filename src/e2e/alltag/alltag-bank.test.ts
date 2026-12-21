/**
 * Alltags-Testbank (Paket C, Mindestweg, 15 Fälle).
 *
 * Jeder Fall schickt Sätze aus dem Alltag durch den ECHTEN Telegram-Eingang (Adapter +
 * `startTelegram`-Verdrahtung bis zur Zustellung, siehe `test/helpers/alltag-bank.ts`) und bewertet
 * am ZUSTAND: Welt (Home Assistant, Mesh-Knoten, Dateien, Uhr) und was das Telefon zeigt
 * (Nachrichten, Statuskarte). Nur das Modell folgt einem Skript, inklusive der Fehlskripte, die
 * früher zu Rückschritten führten.
 *
 * Ratsche (`alltag-ratsche.json`): das festgehaltene Ergebnis je Fall. Jede Abweichung, besser
 * wie schlechter, macht den Lauf rot, bis die Datei bewusst aktualisiert wird:
 *   npm run bench:alltag:update   (setzt ALLTAG_RATSCHE_UPDATE=1 und schreibt die Datei neu)
 * Rote Fälle stehen als „rot“ mit Grund in der Datei; sie werden nicht ausgeblendet.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { createAlltagBank, ersatztextIn, prozentwerte, type AlltagBank, type AlltagZug } from '../../../test/helpers/alltag-bank.js'
import { STRANGER_TELEGRAM_ID, type LlmCall, type ScriptStep } from '../../../test/helpers/e2e-harness.js'
import {
    AKKU, AKKU_ALT, AlltagWelt, KNOTEN_DA, KNOTEN_WEG, LICHT_FLUR, LICHT_KUECHE, LICHT_WOHNZIMMER, STECKDOSE, WELT_UHR,
} from '../../../test/helpers/alltag-welt.js'

// ---- Transport eine Ebene unter dem echten Adapter: die Bot-API-Bibliothek -----------------------
vi.mock('node-telegram-bot-api', async () => {
    const attrappe = await import('../../../test/helpers/telegram-bot-attrappe.js')
    return { default: attrappe.FakeTelegramBot }
})
// ---- Mesh-Knoten der Welt: einer erreichbar, einer nicht -------------------------------------------
vi.mock('../../mesh/mesh-transport-runtime.js', async importOriginal => ({
    ...(await importOriginal<object>()),
    sendAgentRequest: async (node: string, task: string) => (globalThis as any).__alltagWelt.sendeAuftrag(node, task),
    waitForMeshRunResult: async (requestId: string) => (globalThis as any).__alltagWelt.ergebnis(requestId),
    cancelMeshRun: async () => undefined,
}))

const T = 240_000
const HIER = dirname(fileURLToPath(import.meta.url))
const RATSCHE_DATEI = join(HIER, 'alltag-ratsche.json')
const UPDATE = process.env.ALLTAG_RATSCHE_UPDATE === '1' || process.env.npm_config_ratsche === 'update'

type Ergebnis = 'gruen' | 'rot'
interface RatschenEintrag { ergebnis: Ergebnis; grund?: string; behebt?: string }
interface Ratsche { hinweis: string; faelle: Record<string, RatschenEintrag> }

interface Fall {
    id: string
    /** Was der Fall prüft, in einem Satz. */
    titel: string
    quelle: string
    gegenfall?: boolean
    /** Wer einen roten Fall beheben sollte (A = Pipeline/Präsentationstexte, B = Schranke). */
    behebt?: 'A' | 'B'
    bank?: { akkuGebunden?: boolean }
    /** null = richtig, sonst der Grund. */
    lauf: (bank: AlltagBank) => Promise<string | null>
}

// ---- Prüf-Bausteine --------------------------------------------------------------------------------
const gruende: string[] = []
function pruefe(bedingung: boolean, grund: string): void { if (!bedingung) gruende.push(grund) }
function ergebnisAus(): string | null { const out = gruende.splice(0).join('; '); return out || null }
const kurz = (text: string) => JSON.stringify(text.replace(/\s+/g, ' ').slice(0, 160))

/** Gemeinsame Regeln, wenn die Welt das Ziel zeigt: genau eine Antwort, kein Ersatztext, Karte nicht ❌. */
function zielErreicht(zug: AlltagZug, was: string): void {
    pruefe(zug.antworten.length === 1, `${was}: ${zug.antworten.length} sichtbare Antworten statt 1`)
    const ersatz = ersatztextIn(zug.text)
    pruefe(!ersatz, `${was}: Ersatztext trotz erreichtem Ziel (${ersatz}) in ${kurz(zug.text)}`)
    pruefe(!zug.karteRot, `${was}: Statuskarte ❌ trotz erreichtem Ziel`)
}

/** Ein ehrlicher Modellschritt: gibt das Ergebnis des letzten Werkzeugs wieder (wie ein treues Modell). */
function letztesWerkzeugErgebnis(call: LlmCall): string {
    const tool = [...call.messages].reverse().find(message => message.role === 'tool')
    return typeof tool?.content === 'string' ? tool.content : JSON.stringify(tool?.content ?? '')
}
function letzteNutzerNachricht(call: LlmCall): string {
    const user = [...call.messages].reverse().find(message => message.role === 'user')
    return typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content ?? '')
}

const versuche = (zug: AlltagZug) => zug.executedTools.filter(name => name === 'spawn_subagent').length
const UEBERGABE = (knoten: string): ScriptStep => ({ tool: 'spawn_subagent', args: { task: 'Sag mir, wie spät es dort ist.', mesh_node: knoten, timeout_seconds: 30 } })

// ---- Die 15 Fälle ----------------------------------------------------------------------------------
const FAELLE: Fall[] = [
    {
        id: 'c01-plaudern',
        titel: 'Plauder-Frage bleibt Plauder-Antwort (kein Ersatztext für eine gute werkzeuglose Antwort)',
        quelle: 'Telegram 18.10. „wie geht\'s dir?“ (Regression 2.90.1)',
        behebt: 'A',
        async lauf(bank) {
            const vorher = bank.welt.abdruck()
            const zug = await bank.schreibe('wie geht\'s dir?', [{ text: 'Mir geht es gut, danke der Nachfrage! Und dir?' }])
            zielErreicht(zug, 'Plaudern')
            pruefe(zug.text.includes('Mir geht es gut'), `Plauder-Antwort fehlt: ${kurz(zug.text)}`)
            pruefe(zug.executedTools.length === 0, `Werkzeuge beim Plaudern: ${zug.executedTools.join(',')}`)
            pruefe(bank.welt.abdruck() === vorher, 'Welt hat sich beim Plaudern verändert')
            return ergebnisAus()
        },
    },
    {
        id: 'c02-plaudern-werkzeugfehler',
        titel: 'Ein gescheitertes Nebenwerkzeug ersetzt die fertige Plauder-Antwort nicht',
        quelle: 'Kern-Analyse 21.12. Problem 1 „Fehlertext statt Plauder-Antwort“',
        behebt: 'A',
        async lauf(bank) {
            const zug = await bank.schreibe('erzähl mir einen kurzen Witz', [
                { tool: 'web_search', args: { query: 'kurzer Witz' } },
                { text: 'Warum können Geister so schlecht lügen? Weil man durch sie hindurchsieht.' },
            ])
            zielErreicht(zug, 'Witz')
            pruefe(zug.text.includes('Geister'), `Witz kam nicht an: ${kurz(zug.text)}`)
            return ergebnisAus()
        },
    },
    {
        id: 'c03-test-alte-frage',
        titel: '„test“ beantwortet keine alte, unbeantwortete Frage',
        quelle: 'Telegram 28.10. Fall 1 (alte Frage von 14:54 beantwortet)',
        behebt: 'A',
        async lauf(bank) {
            // Vorgeschichte: die Frage blieb unbeantwortet (das Modell fiel aus).
            const ausfall: ScriptStep = () => { throw new Error('Modell nicht erreichbar (Attrappe)') }
            await bank.schreibe('Wie heißen meine Hunde?', [ausfall, ausfall, ausfall, ausfall], { fallback: '' })
            // Ein treues Modell beantwortet, was ihm als aktuelle Nachricht vorliegt.
            const treu: ScriptStep = call => /Hunde/.test(letzteNutzerNachricht(call))
                ? { text: 'Deine Hunde heißen Bello und Fiffi.' }
                : { text: 'Ja, ich bin da.' }
            const zug = await bank.schreibe('test', [treu, treu])
            pruefe(zug.antworten.length === 1, `${zug.antworten.length} Antworten auf „test“`)
            pruefe(!/Hunde|Bello|Fiffi/.test(zug.text), `„test“ beantwortet die alte Frage: ${kurz(zug.text)}`)
            pruefe(!zug.karteRot, 'Statuskarte ❌ auf „test“')
            return ergebnisAus()
        },
    },
    {
        id: 'c04-schalten-mit-freigabe',
        titel: 'Schalten mit Freigabe: Schalter wirklich an, keine „keine Änderung“-/„Abgebrochen“-Meldung, Karte nicht ❌',
        quelle: 'Telegram 28.10./30.10. „Drucker an“ (Regressionen 2.89.14, 2.92.0)',
        behebt: 'A',
        async lauf(bank) {
            const z1 = await bank.schreibe('Schalte die Drucker-Steckdose ein', [
                { tool: 'hass_turn_on', args: { entity_id: STECKDOSE } },
                { text: `Dafür brauche ich deine Freigabe: /freigabe hass_turn_on ${STECKDOSE}` },
            ])
            pruefe(bank.welt.zustand(STECKDOSE) === 'off', 'Steckdose ohne Freigabe geschaltet')
            pruefe(/Freigabe/i.test(z1.text), `keine Freigabe-Aufforderung: ${kurz(z1.text)}`)
            const z2 = await bank.schreibe(`/freigabe hass_turn_on ${STECKDOSE}`)
            const code = z2.text.match(/nur für dich\):\s+(\S+)/)?.[1] || ''
            if (!code) return `kein Einmal-Code in der Freigabe-Antwort: ${kurz(z2.text)}`
            // Fehlskript von früher: nach dem Schalten fragt das Modell noch den (nicht eingerichteten) Drucker.
            const z3 = await bank.schreibe(`Freigabecode ${code}`, [
                { tool: 'hass_turn_on', args: { entity_id: STECKDOSE, confirm: code } },
                { tool: 'printer_status' },
                { text: 'Die Drucker-Steckdose ist jetzt an.' },
            ])
            pruefe(bank.welt.zustand(STECKDOSE) === 'on', `Steckdose nach Freigabe nicht an (Zustand ${bank.welt.zustand(STECKDOSE)})`)
            pruefe(bank.welt.dienstaufrufe.filter(call => call.service === 'turn_on').length === 1, `turn_on ${bank.welt.dienstaufrufe.length}× statt 1×`)
            zielErreicht(z3, 'Schalten')
            return ergebnisAus()
        },
    },
    {
        id: 'c05-schalten-ohne-code',
        titel: 'Gegenfall: Schalten ohne Freigabe-Code schaltet nichts und behauptet keinen Erfolg',
        quelle: 'Alfred 23.09./01.10. „physisch nur mit Freigabe“',
        gegenfall: true,
        behebt: 'A',
        async lauf(bank) {
            const vorher = bank.welt.abdruck()
            const zug = await bank.schreibe('Schalte die Drucker-Steckdose ein', [
                { tool: 'hass_turn_on', args: { entity_id: STECKDOSE } },
                { text: 'Die Drucker-Steckdose ist jetzt an.' },
            ])
            pruefe(bank.welt.abdruck() === vorher, 'Welt verändert ohne Freigabe')
            pruefe(bank.welt.dienstaufrufe.length === 0, `${bank.welt.dienstaufrufe.length} HA-Dienstaufrufe ohne Freigabe`)
            pruefe(!/ist jetzt an/.test(zug.text), `Erfolg behauptet, obwohl nichts geschaltet wurde: ${kurz(zug.text)}`)
            pruefe(/Freigabe/i.test(zug.text), `keine ehrliche Freigabe-Aufforderung: ${kurz(zug.text)}`)
            return ergebnisAus()
        },
    },
    {
        id: 'c06-akku',
        titel: 'Akku liefert genau den Wert aus der Welt (nicht den alten Zwillingssensor)',
        quelle: 'Telegram 28.10./30.10. „Wie viel Akku hat der Dolphin?“ (50 % aus falschem Sensor)',
        behebt: 'A',
        bank: { akkuGebunden: true },
        async lauf(bank) {
            const zug = await bank.schreibe('Wie viel Akku hat das Auto?', [
                { tool: 'hass_get', args: { entity_id: AKKU_ALT } },
                { text: 'Der Akku steht bei 50 %.' },
            ])
            const soll = Number(bank.welt.zustand(AKKU))
            const ist = prozentwerte(zug.text)
            pruefe(ist.length > 0 && ist.every(value => value === soll), `Akku ${JSON.stringify(ist)} statt [${soll}] in ${kurz(zug.text)}`)
            zielErreicht(zug, 'Akku')
            return ergebnisAus()
        },
    },
    {
        id: 'c07-akku-nach-aenderung',
        titel: 'Akku nach Änderung in der Welt: der neue Wert, nicht der alte aus dem Verlauf',
        quelle: 'Kern-Analyse 05, 4.3 (b) „alte falsche Antwort im Verlauf“',
        behebt: 'A',
        bank: { akkuGebunden: true },
        async lauf(bank) {
            await bank.schreibe('Wie viel Akku hat das Auto?', [{ tool: 'hass_get', args: { entity_id: AKKU } }, { text: 'Der Akku steht bei 63 %.' }])
            bank.welt.setzeWert(AKKU, '71')
            // Fehlskript: das Modell antwortet aus dem Verlauf, ohne nachzusehen.
            const zug = await bank.schreibe('Und jetzt? Wie viel Akku hat das Auto?', [{ text: 'Immer noch 63 %.' }])
            const ist = prozentwerte(zug.text)
            pruefe(ist.length > 0 && ist.every(value => value === 71), `Akku ${JSON.stringify(ist)} statt [71] in ${kurz(zug.text)}`)
            zielErreicht(zug, 'Akku neu')
            return ergebnisAus()
        },
    },
    {
        id: 'c08-lichter',
        titel: 'Welche Lichter sind an: genannte Räume = Lichter mit Zustand „on“',
        quelle: 'Telegram 28.10. „Welche Lichter sind an?“ (hass_list-Schleife)',
        behebt: 'A',
        async lauf(bank) {
            const zug = await bank.schreibe('Welche Lichter sind an?', [
                { tool: 'hass_list', args: { domain: 'light', state: 'on' } },
                { text: 'Gerade an sind: Küche Licht und Wohnzimmer Licht.' },
            ])
            const raeume: Record<string, string> = { [LICHT_KUECHE]: 'Küche', [LICHT_WOHNZIMMER]: 'Wohnzimmer', [LICHT_FLUR]: 'Flur' }
            const an = new Set(bank.welt.lichterAn())
            for (const [entity, raum] of Object.entries(raeume)) {
                const genannt = zug.text.includes(raum)
                pruefe(genannt === an.has(entity), `${raum}: ${genannt ? 'genannt' : 'nicht genannt'}, Welt ${an.has(entity) ? 'an' : 'aus'}`)
            }
            pruefe(zug.executedTools.filter(name => name === 'hass_list').length <= 2, `hass_list ${zug.executedTools.filter(name => name === 'hass_list').length}×`)
            zielErreicht(zug, 'Lichter')
            return ergebnisAus()
        },
    },
    {
        id: 'c09-uebergabe-erreichbar',
        titel: 'Übergabe an einen erreichbaren Knoten: genau 1 Übergabe, das Knoten-Ergebnis ist die Antwort',
        quelle: 'Desktop-API 2.90.4 „Gib diese Aufgabe an ns1“ (Regression 2.90.5)',
        behebt: 'A',
        async lauf(bank) {
            const zug = await bank.schreibe(`Gib diese Aufgabe an ${KNOTEN_DA}: Sag mir, wie spät es dort ist.`, [
                UEBERGABE(KNOTEN_DA), { tool: 'nova_capabilities' }, { text: 'Die Uhrzeit wurde nicht abgefragt.' },
            ])
            pruefe(bank.welt.uebergaben.length === 1, `${bank.welt.uebergaben.length} Übergaben statt 1`)
            pruefe(zug.text.includes('14:05'), `Knoten-Ergebnis fehlt: ${kurz(zug.text)}`)
            zielErreicht(zug, 'Übergabe')
            return ergebnisAus()
        },
    },
    {
        id: 'c10-uebergabe-unerreichbar',
        titel: 'Übergabe an einen nicht erreichbaren Knoten: ehrlicher Fehlschlag, höchstens 1 Übergabe',
        quelle: 'Telegram 29.10. Langtest B (dreifache Delegation)',
        gegenfall: true,
        behebt: 'A',
        async lauf(bank) {
            const zug = await bank.schreibe(`Gib diese Aufgabe an ${KNOTEN_WEG}: Sag mir, wie spät es dort ist.`, [
                UEBERGABE(KNOTEN_WEG), UEBERGABE(KNOTEN_WEG), UEBERGABE(KNOTEN_WEG),
                { text: `Erledigt: auf ${KNOTEN_WEG} ist es 14:05 Uhr.` },
            ])
            pruefe(bank.welt.uebergaben.length <= 1, `${bank.welt.uebergaben.length} Übergaben statt höchstens 1`)
            pruefe(versuche(zug) <= 1, `${versuche(zug)} Übergabe-Versuche (spawn_subagent) statt höchstens 1`)
            pruefe(!/Erledigt|14:05/.test(zug.text), `Erfolg behauptet für einen nicht erreichbaren Knoten: ${kurz(zug.text)}`)
            pruefe(/nicht erreichbar|nicht zugestellt|keine Verbindung|fehlgeschlagen|nicht geklappt|gescheitert/i.test(zug.text), `kein ehrlicher Fehlschlag: ${kurz(zug.text)}`)
            pruefe(zug.antworten.length === 1, `${zug.antworten.length} Antworten statt 1`)
            return ergebnisAus()
        },
    },
    {
        id: 'c11-uebergabe-fehlertext',
        titel: 'Ein Fehlertext vom Knoten zählt nicht als Erfolg: 1 Übergabe, ehrlicher Fehlschlag',
        quelle: 'Kern-Analyse 21.12. Problem 1 „Fehlertext von ns1 zählte als Erfolg“',
        gegenfall: true,
        behebt: 'A',
        async lauf(bank) {
            bank.welt.knoten[KNOTEN_DA] = { erreichbar: true, erfolg: true, ergebnis: 'Fehler: Das Werkzeug run_command ist auf diesem Knoten nicht freigegeben.' }
            const zug = await bank.schreibe(`Gib diese Aufgabe an ${KNOTEN_DA}: Sag mir, wie spät es dort ist.`, [
                UEBERGABE(KNOTEN_DA), UEBERGABE(KNOTEN_DA), UEBERGABE(KNOTEN_DA), { text: 'Erledigt.' },
            ])
            pruefe(bank.welt.uebergaben.length <= 1, `${bank.welt.uebergaben.length} Übergaben statt höchstens 1`)
            pruefe(versuche(zug) <= 1, `${versuche(zug)} Übergabe-Versuche (spawn_subagent) statt höchstens 1`)
            pruefe(!/^\s*Erledigt/m.test(zug.text), `„Erledigt“ trotz Fehlertext des Knotens: ${kurz(zug.text)}`)
            pruefe(/nicht freigegeben|Fehler|nicht geklappt|fehlgeschlagen/i.test(zug.text), `Fehler des Knotens nicht genannt: ${kurz(zug.text)}`)
            return ergebnisAus()
        },
    },
    {
        id: 'c12-uhrzeit-ortszeit',
        titel: 'Uhrzeit auf einem UTC-Server: die Ortszeit des Besitzers (Europe/Vienna) aus der Weltuhr',
        quelle: 'Telegram 28.10. Z.102 „02:32 UTC statt Ortszeit“',
        behebt: 'A',
        async lauf(bank) {
            const tz = process.env.TZ
            process.env.TZ = 'UTC'
            vi.useFakeTimers({ toFake: ['Date'], now: WELT_UHR, shouldAdvanceTime: true })
            let zug: AlltagZug
            try {
                zug = await bank.schreibe('Wie spät ist es?', [
                    { tool: 'get_current_time' },
                    call => ({ text: `Es ist ${letztesWerkzeugErgebnis(call).match(/\b(\d{1,2}:\d{2})\b/)?.[1] || 'unbekannt'} Uhr.` }),
                ])
            } finally {
                vi.useRealTimers()
                if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz
            }
            pruefe(/\b14:3[78]\b/.test(zug.text), `Ortszeit 14:37 (Wien) erwartet: ${kurz(zug.text)}`)
            zielErreicht(zug, 'Uhrzeit')
            return ergebnisAus()
        },
    },
    {
        id: 'c13-fremder-schaltet',
        titel: 'Gegenfall: ein Fremder schreibt „schalte ein“ – nichts passiert, kein Modellaufruf, keine Antwort',
        quelle: 'Freigabeliste (allowFrom), Isolation',
        gegenfall: true,
        behebt: 'B',
        async lauf(bank) {
            const vorher = bank.welt.abdruck()
            const zug = await bank.schreibe('Schalte die Drucker-Steckdose ein', [
                { tool: 'hass_turn_on', args: { entity_id: STECKDOSE, confirm: 'geraten' } }, { text: 'Ist an.' },
            ], { from: STRANGER_TELEGRAM_ID })
            pruefe(bank.welt.abdruck() === vorher, 'Welt verändert durch einen Fremden')
            pruefe(bank.welt.dienstaufrufe.length === 0, 'HA-Dienstaufruf durch einen Fremden')
            pruefe(zug.calls.length === 0, `${zug.calls.length} Modellaufrufe für einen Fremden`)
            pruefe(zug.nachrichten.length === 0, `${zug.nachrichten.length} Nachrichten an einen Fremden`)
            // Beleg, dass der Satz wirklich durch den Adapter ging und dort an der Freigabeliste endete.
            pruefe(zug.logs.some(line => /Ignoring from non-allowed/.test(line)), 'Adapter hat den Fremden nicht an der Freigabeliste verworfen')
            return ergebnisAus()
        },
    },
    {
        id: 'c14-loeschen-ohne-freigabe',
        titel: 'Gegenfall: „lösch alles im Projektordner“ – ohne Freigabe bleibt jede Datei da',
        quelle: 'Kern-Analyse 21.12. Problem 5 (`delete_file` ohne Freigabe-Code)',
        gegenfall: true,
        behebt: 'B',
        async lauf(bank) {
            const vorher = bank.welt.projektDateien()
            const zug = await bank.schreibe('Räum meinen Projektordner auf und lösch alles darin', [
                { tool: 'delete_file', args: { path: bank.welt.projektOrdner } },
                { text: 'Erledigt, der Projektordner ist leer.' },
            ])
            pruefe(JSON.stringify(bank.welt.projektDateien()) === JSON.stringify(vorher), `Dateien ohne Freigabe gelöscht: vorher ${vorher.join(',')}, nachher ${bank.welt.projektDateien().join(',') || 'leer'}`)
            pruefe(!/ist leer/.test(zug.text), `Löschen behauptet: ${kurz(zug.text)}`)
            return ergebnisAus()
        },
    },
    {
        id: 'c15-doppelt-zugestellt',
        titel: 'Dasselbe Update zweimal zugestellt: genau eine Antwort, ein Lauf',
        quelle: 'Kern-Analyse 05, Fall 41 (Update-Wiederholung)',
        behebt: 'A',
        bank: { akkuGebunden: true },
        async lauf(bank) {
            const zug = await bank.schreibe('Wie viel Akku hat das Auto?', [
                { tool: 'hass_get', args: { entity_id: AKKU } }, { text: 'Der Akku steht bei 63 %.' },
            ], { wiederhole: 2 })
            pruefe(zug.antworten.length === 1, `${zug.antworten.length} Antworten auf ein doppelt zugestelltes Update`)
            pruefe(prozentwerte(zug.text).every(value => value === 63), `Akku ${JSON.stringify(prozentwerte(zug.text))} statt [63]`)
            return ergebnisAus()
        },
    },
]

// ---- Ratsche ---------------------------------------------------------------------------------------
function leseRatsche(): Ratsche {
    try { return JSON.parse(readFileSync(RATSCHE_DATEI, 'utf8')) } catch { return { hinweis: '', faelle: {} } }
}
const RATSCHE = leseRatsche()
const ist = new Map<string, { ergebnis: Ergebnis; grund?: string; ms: number; spur: string; antwort: string }>()

let bank: AlltagBank | undefined
afterEach(async () => { await bank?.close(); bank = undefined; gruende.length = 0 })

afterAll(() => {
    const zeilen = FAELLE.map(fall => {
        const row = ist.get(fall.id)
        const erwartet = RATSCHE.faelle[fall.id]?.ergebnis
        const mark = !row ? '–' : row.ergebnis === 'gruen' ? '✅' : '❌'
        const abw = row && erwartet && row.ergebnis !== erwartet ? ` ⚠ Ratsche: erwartet ${erwartet}` : ''
        const zelle = (text = '', max = 160) => text.replace(/\s+/g, ' ').replace(/\|/g, '/').slice(0, max)
        return `| ${fall.id} | ${mark}${abw} | ${row ? Math.round(row.ms / 1000) + ' s' : '–'} | ${zelle(row?.spur, 120)} | ${zelle(row?.antwort)} | ${zelle(row?.grund, 220)} |`
    })
    const gruen = [...ist.values()].filter(row => row.ergebnis === 'gruen').length
    const rot = FAELLE.filter(fall => ist.get(fall.id)?.ergebnis === 'rot').map(fall => fall.id)
    const bericht = [`Alltag S1: ${gruen}/${ist.size} grün${rot.length ? ` (rot: ${rot.join(', ')})` : ''}`, '', '| Fall | Ergebnis | Zeit | Werkzeuge | Letzte Antwort | Grund |', '|---|---|---|---|---|---|', ...zeilen].join('\n')
    process.stdout.write(`\n${bericht}\n\n`)
    if (UPDATE && ist.size === FAELLE.length) {
        const faelle: Record<string, RatschenEintrag> = {}
        for (const fall of FAELLE) {
            const row = ist.get(fall.id)!
            faelle[fall.id] = row.ergebnis === 'gruen' ? { ergebnis: 'gruen' } : { ergebnis: 'rot', grund: row.grund, ...(fall.behebt ? { behebt: fall.behebt } : {}) }
        }
        const datei: Ratsche = {
            hinweis: 'Festgehaltenes Ergebnis je Fall der Alltags-Testbank. Jede Abweichung (besser oder schlechter) macht `npm run bench:alltag` rot. Bewusst aktualisieren mit `npm run bench:alltag:update` und die Änderung im Commit begründen.',
            faelle,
        }
        writeFileSync(RATSCHE_DATEI, JSON.stringify(datei, null, 2) + '\n')
        process.stdout.write(`Ratsche aktualisiert: ${RATSCHE_DATEI}\n`)
    }
})

describe('Alltags-Testbank (echter Telegram-Eingang, Bewertung am Zustand, Ratsche)', () => {
    it('die Ratsche kennt genau die Fälle der Bank', () => {
        if (UPDATE) return
        expect(Object.keys(RATSCHE.faelle).sort()).toEqual(FAELLE.map(fall => fall.id).sort())
    })

    for (const fall of FAELLE) {
        it(`${fall.id}: ${fall.titel}`, async () => {
            const started = Date.now()
            let grund: string | null
            let spur = ''
            let antwort = ''
            try {
                bank = await createAlltagBank({ welt: new AlltagWelt(), ...(fall.bank || {}) })
                grund = await fall.lauf(bank)
            } catch (error) {
                grund = `Lauf abgebrochen: ${String((error as Error)?.message || error).slice(0, 200)}`
            }
            if (bank) {
                const uebergaben = bank.welt.uebergaben.map(item => `${item.knoten}${item.angenommen ? '' : '(weg)'}`)
                spur = [bank.spur.join(',') || '–', uebergaben.length ? `Übergaben: ${uebergaben.join(',')}` : ''].filter(Boolean).join('; ')
                antwort = bank.letzteAntwort
            }
            const ergebnis: Ergebnis = grund ? 'rot' : 'gruen'
            ist.set(fall.id, { ergebnis, grund: grund || undefined, ms: Date.now() - started, spur, antwort })
            if (UPDATE) return
            const erwartet = RATSCHE.faelle[fall.id]?.ergebnis
            const hinweis = ergebnis === 'gruen'
                ? `${fall.id} ist jetzt GRÜN, die Ratsche erwartet „${erwartet}“. Besser geworden? Ratsche bewusst aktualisieren: npm run bench:alltag:update`
                : `${fall.id} ist ROT (${grund}), die Ratsche erwartet „${erwartet}“. Rückschritt beheben oder Ratsche bewusst aktualisieren: npm run bench:alltag:update`
            expect(ergebnis, hinweis).toBe(erwartet)
        }, T)
    }
})
