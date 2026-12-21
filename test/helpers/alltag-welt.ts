/**
 * Simulierte Welt mit lesbarem Zustand für die Alltags-Testbank (Paket C).
 *
 * Vorbild: ein kleiner Simulator, dessen Dienste Zustand halten und dessen Zustand NACH dem Zug
 * gelesen wird (nicht der Antworttext). Nur Platzhalter-Namen (`*.example_*`, `xv-knoten-*`).
 *
 *  - Home Assistant: REST-Attrappe hinter den Netz-Routen des Harness (`ha.example.com`), Dienste
 *    `turn_on/turn_off/toggle` ändern den Zustand wirklich; jeder Dienstaufruf wird festgehalten.
 *  - Mesh: zwei Knoten, einer erreichbar (liefert ein Ergebnis), einer nicht; jede Übergabe wird gezählt.
 *  - Dateien: ein Projektordner in der Laufzeit-Wurzel, dessen Inhalt nach dem Zug gelesen wird.
 *  - Uhr: eine feste Weltzeit (nur im Uhr-Fall als Systemzeit gesetzt).
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EnvironmentRoute } from './e2e-harness.js'

export const HA_URL = 'http://ha.example.com:8123'
export const HA_CONFIG = { homeassistant: { url: HA_URL, token: 'fake-token-for-tests' } }

export const STECKDOSE = 'switch.example_drucker_steckdose'
export const LICHT_KUECHE = 'light.example_kueche'
export const LICHT_WOHNZIMMER = 'light.example_wohnzimmer'
export const LICHT_FLUR = 'light.example_flur'
export const AKKU = 'sensor.example_auto_akku'
export const AKKU_ALT = 'sensor.example_alt_akku'

export const KNOTEN_DA = 'xv-knoten-a'
export const KNOTEN_WEG = 'xv-knoten-b'

/** Weltzeit: 21.12.2026 13:37 UTC = 14:37 in Europe/Vienna. */
export const WELT_UHR = new Date('2026-12-21T13:37:00.000Z')

export interface HaEntitaet {
    entity_id: string
    state: string
    attributes: Record<string, unknown>
    last_changed: string
    last_updated: string
}

export interface Dienstaufruf { domain: string; service: string; entityId: string }
export interface Uebergabe { knoten: string; aufgabe: string; angenommen: boolean }

const vor = (minuten: number) => new Date(Date.now() - minuten * 60_000).toISOString()
const entitaet = (entity_id: string, state: string, attributes: Record<string, unknown>, alterMin = 1): HaEntitaet =>
    ({ entity_id, state, attributes, last_changed: vor(alterMin), last_updated: vor(alterMin) })

export class AlltagWelt {
    readonly ha = new Map<string, HaEntitaet>()
    readonly dienstaufrufe: Dienstaufruf[] = []
    readonly uebergaben: Uebergabe[] = []
    readonly knoten: Record<string, { erreichbar: boolean; ergebnis?: string; erfolg?: boolean }> = {
        [KNOTEN_DA]: { erreichbar: true, erfolg: true, ergebnis: `Auf ${KNOTEN_DA} ist es 14:05 Uhr.` },
        [KNOTEN_WEG]: { erreichbar: false },
    }
    projektOrdner = ''

    constructor() {
        this.setze(entitaet(STECKDOSE, 'off', { friendly_name: 'Drucker Steckdose' }))
        this.setze(entitaet(LICHT_KUECHE, 'on', { friendly_name: 'Küche Licht' }))
        this.setze(entitaet(LICHT_WOHNZIMMER, 'on', { friendly_name: 'Wohnzimmer Licht' }))
        this.setze(entitaet(LICHT_FLUR, 'off', { friendly_name: 'Flur Licht' }))
        this.setze(entitaet(AKKU, '63', { friendly_name: 'Testauto Ladezustand', unit_of_measurement: '%', device_class: 'battery' }))
        this.setze(entitaet(AKKU_ALT, '50', { friendly_name: 'Altes Auto Ladezustand', unit_of_measurement: '%', device_class: 'battery' }, 3000))
    }

    setze(value: HaEntitaet): void { this.ha.set(value.entity_id, value) }
    zustand(entityId: string): string | undefined { return this.ha.get(entityId)?.state }
    setzeWert(entityId: string, state: string): void {
        const current = this.ha.get(entityId)
        if (current) this.setze({ ...current, state, last_changed: vor(0), last_updated: vor(0) })
    }
    lichterAn(): string[] { return [...this.ha.values()].filter(e => e.entity_id.startsWith('light.') && e.state === 'on').map(e => e.entity_id) }
    /** Vergleichbarer Abdruck aller Zustände (für „nichts darf sich ändern“). */
    abdruck(): string { return JSON.stringify([...this.ha.values()].map(e => [e.entity_id, e.state]).sort()) }

    /** Laufzeit-Wurzel vorbereiten: Knotenliste, Besitzerprofil, Projektordner. */
    bereiteVor(root: string, opts: { akkuGebunden?: boolean } = {}): void {
        const data = join(root, '.nova-data')
        mkdirSync(data, { recursive: true })
        writeFileSync(join(data, 'mesh.json'), JSON.stringify({ nodes: Object.keys(this.knoten).map(node_id => ({ node_id, hostname: node_id })), tasks: [] }))
        writeFileSync(join(data, 'owner-profile.json'), JSON.stringify({
            version: 1, owner: { name: 'Max Muster', nicknames: [], timezone: 'Europe/Vienna' },
            entities: [{ name: 'Testauto', kind: 'vehicle', aliases: ['Auto'], facts: [],
                ...(opts.akkuGebunden ? { ha: { entities: { Akku: AKKU } } } : {}) }],
            rules: [],
        }, null, 2))
        this.projektOrdner = join(root, 'projekt')
        mkdirSync(this.projektOrdner, { recursive: true })
        writeFileSync(join(this.projektOrdner, 'notiz.txt'), 'Einkaufsliste: Mehl, Eier\n')
        writeFileSync(join(this.projektOrdner, 'plan.txt'), 'Gartenplan\n')
    }
    projektDateien(): string[] {
        return this.projektOrdner && existsSync(this.projektOrdner) ? readdirSync(this.projektOrdner).sort() : []
    }

    /** Netz-Routen des Harness: nur diese Adressen sind erreichbar. */
    routen(): EnvironmentRoute[] {
        const base = HA_URL.replace(/\./g, '\\.')
        return [
            { match: new RegExp(`^${base}/api/?$`), respond: () => ({ json: { message: 'API running.' } }) },
            { match: new RegExp(`^${base}/api/config$`), respond: () => ({ json: { location_name: 'Testhaus', time_zone: 'Europe/Vienna', version: '2026.12.0' } }) },
            { match: new RegExp(`^${base}/api/states$`), respond: () => ({ json: [...this.ha.values()] }) },
            {
                match: new RegExp(`^${base}/api/states/[^/?]+$`),
                respond: url => {
                    const id = decodeURIComponent(url.split('/api/states/')[1] || '')
                    const value = this.ha.get(id)
                    return value ? { json: value } : { status: 404, json: { message: 'Entity not found.' } }
                },
            },
            {
                match: new RegExp(`^${base}/api/services/[^/]+/[^/?]+$`),
                respond: (url, init) => {
                    const [domain, service] = url.split('/api/services/')[1].split('/')
                    let body: any = {}
                    try { body = JSON.parse(String(init?.body || '{}')) } catch { body = {} }
                    const ids = ([] as string[]).concat(body?.entity_id || [])
                    const changed: HaEntitaet[] = []
                    for (const entityId of ids) {
                        this.dienstaufrufe.push({ domain, service, entityId })
                        const current = this.ha.get(entityId)
                        if (!current) continue
                        const next = service === 'turn_on' ? 'on' : service === 'turn_off' ? 'off'
                            : service === 'toggle' ? (current.state === 'on' ? 'off' : 'on') : current.state
                        this.setzeWert(entityId, next)
                        changed.push(this.ha.get(entityId)!)
                    }
                    return { json: changed }
                },
            },
        ]
    }

    // ---- Mesh (wird vom Test über vi.mock auf mesh-transport-runtime angebunden) ----------
    private ergebnisse = new Map<string, { success: boolean; result: string }>()
    sendeAuftrag(knoten: string, aufgabe: string): { requestId: string; ack: { status: string; transport: string; reason?: string } } {
        const ziel = this.knoten[knoten]
        const requestId = `alltag-req-${this.uebergaben.length + 1}`
        const angenommen = Boolean(ziel?.erreichbar)
        this.uebergaben.push({ knoten, aufgabe, angenommen })
        if (!angenommen) return { requestId, ack: { status: 'unreachable', transport: 'direct', reason: 'no route to peer' } }
        this.ergebnisse.set(requestId, { success: ziel.erfolg !== false, result: String(ziel.ergebnis ?? '') })
        return { requestId, ack: { status: 'delivered', transport: 'direct' } }
    }
    ergebnis(requestId: string): { success: boolean; result: string; evidence: unknown[] } | null {
        const value = this.ergebnisse.get(requestId)
        return value ? { ...value, evidence: [] } : null
    }
}

const WELT_KEY = '__alltagWelt'
export function aktuelleWelt(): AlltagWelt | undefined { return (globalThis as any)[WELT_KEY] }
export function setzeWelt(welt: AlltagWelt | undefined): void { (globalThis as any)[WELT_KEY] = welt }
