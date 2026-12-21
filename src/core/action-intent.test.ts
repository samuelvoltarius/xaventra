import { describe, expect, it } from 'vitest'

it('requires provider evidence for a parcel status instead of model imagination', () => {
    expect(detectActionIntent('Verfolge DHL 12345678')).toEqual({ requiresTool: true, kind: 'web' })
})

it.each(['Recherchiere Informationen über einen Fotografen', 'Suche weiter im Internet nach mir', 'Google bitte nach dem Unternehmen'])('recognizes research request: %s', text => {
    expect(detectActionIntent(text)).toEqual({ requiresTool: true, kind: 'web' })
})
import { conversationResponseGuidance, detectActionIntent, honestNoToolResponse, responseClaimsCompletedAction, toolProvidesActionEvidence } from './action-intent.js'

describe('action intent evidence gate', () => {
    it('adds conversational guidance only for a clear non-execution turn', () => {
        expect(conversationResponseGuidance('Ich installiere dich morgen nativ.')).toContain('kein Ausführungsauftrag')
        expect(conversationResponseGuidance('Installiere Docker')).toBe('')
        expect(conversationResponseGuidance('Wie spät ist es?')).toBe('')
        expect(conversationResponseGuidance('Ich installiere dich morgen; prüfe jetzt die URL https://example.org')).toBe('')
    })
    it.each([
        'Du wirst nun ent docker und native installiert dann hast du die Full power',
        'Ich installiere dich morgen nativ.',
        'Wir starten den Dienst später neu.',
        'Der Dienst wird morgen neu gestartet.',
        'Ich habe Docker installiert.',
        'Wie installiere ich Docker?',
        'Erkläre mir, wie ich Docker installiere.',
        'Was bedeutet „Installiere Docker“?',
    ])('does not turn a statement or explanation into an action: %s', text => {
        expect(detectActionIntent(text)).toEqual({ requiresTool: false, kind: 'none' })
    })
    it.each([
        'Installiere Docker',
        'Kannst du Docker installieren?',
        'Ich möchte, dass du Docker installierst.',
        'Du sollst Docker installieren.',
        'Ich installiere dich später, aber starte jetzt den Dienst.',
        'Du wirst nativ installiert und prüfe jetzt den Systemstatus.',
        'Wie installiere ich Docker? Installiere es bitte.',
    ])('retains actual requests, including mixed messages: %s', text => {
        expect(detectActionIntent(text).requiresTool).toBe(true)
    })
    it.each(['check mal url -sS --get https://search.example/search', 'Prüfe diese URL https://example.org', 'fetch https://example.org'])('requires real web evidence for URL checks: %s', text => {
        expect(detectActionIntent(text)).toEqual({ requiresTool: true, kind: 'web' })
    })
    it('requires tools for screenshots and live system state', () => {
        expect(detectActionIntent('Kannst du mir einen Screenshot vom Display senden?')).toEqual({ requiresTool: true, kind: 'screenshot' })
        expect(detectActionIntent('kannst du einen screnn shot machen').kind).toBe('screenshot')
        expect(detectActionIntent('Welche Programme sind gerade offen?')).toEqual({ requiresTool: true, kind: 'system-state' })
        expect(detectActionIntent('Wie spät ist es?').requiresTool).toBe(true)
        expect(detectActionIntent('Welche Modelle laufen aktuell auf dem Spark?')).toEqual({ requiresTool: true, kind: 'system-state' })
        expect(detectActionIntent('Wo läuft der Main?')).toEqual({ requiresTool: true, kind: 'system-state' })
        expect(detectActionIntent('Zeige die Nodes, die online sind.')).toEqual({ requiresTool: true, kind: 'system-state' })
    })

    it('requires a successful tool for typo-tolerant image creation requests', () => {
        expect(detectActionIntent('erstelll mir ein bild von salzburg')).toEqual({
            requiresTool: true,
            kind: 'image-generation',
        })
    })

    it('treats inflected German installation requests as device actions', () => {
        expect(detectActionIntent('Installiere Codex auf dem aktuellen Main')).toEqual({
            requiresTool: true,
            kind: 'device-action',
        })
    })

    it('treats explicit tool execution and replay requests as actions', () => {
        expect(detectActionIntent('Wiederhole denselben Toolaufruf ohne doppelte Wirkung.')).toEqual({
            requiresTool: true,
            kind: 'generic-action',
        })
        expect(detectActionIntent('Führe den Werkzeugaufruf aus.').requiresTool).toBe(true)
    })

    it('routes natural project and workspace questions through file tools', () => {
        expect(detectActionIntent('Lies beide Dateien /tmp/a.txt und /tmp/b.txt')).toEqual({ requiresTool: true, kind: 'file' })
        expect(detectActionIntent('Lies /tmp/a.txt und /tmp/b.txt mit read_file')).toEqual({ requiresTool: true, kind: 'file' })
        expect(detectActionIntent('Read C:\\work\\a.txt with read_file')).toEqual({ requiresTool: true, kind: 'file' })
        expect(detectActionIntent('Read both files and add the totals')).toEqual({ requiresTool: true, kind: 'file' })
        expect(detectActionIntent('Schau dir package.json in meinem Projekt an').kind).toBe('file')
        expect(detectActionIntent('Analysiere bitte den verbundenen Workspace').kind).toBe('file')
        expect(detectActionIntent('Suche im Repo nach dem Model Router')).toEqual({ requiresTool: true, kind: 'file' })
    })

    it('does not treat discovery or skill planning as action fulfillment', () => {
        expect(toolProvidesActionEvidence('nova_capabilities')).toBe(false)
        expect(toolProvidesActionEvidence('resolve_capability')).toBe(false)
        expect(toolProvidesActionEvidence('build_skill')).toBe(false)
        expect(toolProvidesActionEvidence('load_skill_pack')).toBe(false)
        expect(toolProvidesActionEvidence('self_setup_plan')).toBe(false)
        expect(toolProvidesActionEvidence('self_setup_research')).toBe(false)
        expect(toolProvidesActionEvidence('generate_image')).toBe(true)
        expect(toolProvidesActionEvidence('send_file')).toBe(true)
    })

    it('2.89.4: workstation action orders are device actions (live: „dann mach es auf und versuch es nochmal“)', () => {
        expect(detectActionIntent('Sie hat Computer-Use … dann mach es auf und versuch es nochmal')).toEqual({
            requiresTool: true, kind: 'device-action',
        })
        expect(detectActionIntent('öffne die Seite auf deinem Arbeitsplatz').kind).toBe('device-action')
        expect(detectActionIntent('öffnen den Browser auf deinem Desktop').kind).toBe('device-action')
        expect(detectActionIntent('versuch es im Browser auf deinem Rechner').kind).toBe('device-action')
    })

    it('2.89.4: a screenshot is not fulfillment of a pure action order', () => {
        expect(toolProvidesActionEvidence('desktop_screenshot', 'device-action')).toBe(false)
        expect(toolProvidesActionEvidence('desktop_status', 'device-action')).toBe(false)
        expect(toolProvidesActionEvidence('desktop_control', 'device-action')).toBe(true)
        expect(toolProvidesActionEvidence('desktop_input', 'device-action')).toBe(true)
        expect(toolProvidesActionEvidence('desktop_screenshot', 'screenshot')).toBe(true)
        expect(toolProvidesActionEvidence('desktop_screenshot')).toBe(true)
    })

    it('2.88: status questions about connections, devices and services need tool evidence (live: „Ja — verbunden.“ without any tool)', () => {
        for (const question of [
            'Ist Home Assistant verbunden? Antworte kurz.',
            'Ist der Drucker erreichbar?',
            'Sind die Lampen im Wohnzimmer eingeschaltet?',
            'Ist Paperless noch angebunden?',
            'Welche Verbindungen sind aktiv?',
            'Funktioniert die Verbindung zu Gmail?',
            'Ist mein NAS online?',
        ]) expect(detectActionIntent(question), question).toEqual({ requiresTool: true, kind: 'system-state' })
        for (const talk of ['Ist das Wort verbunden mit Bindung verwandt?', 'Was bedeutet erreichbar?', 'Bist du online?']) {
            expect(detectActionIntent(talk).requiresTool, talk).toBe(false)
        }
        expect(honestNoToolResponse('system-state')).toBe('Das weiß ich gerade nicht sicher — ich konnte es nicht nachprüfen. Frag mich gleich noch einmal, dann prüfe ich es.')
    })

    it('does not force tools for ordinary conversation', () => {
        expect(detectActionIntent('Erkläre mir, warum der Himmel blau ist.')).toEqual({ requiresTool: false, kind: 'none' })
    })

    it('detects fabricated completion claims', () => {
        expect(responseClaimsCompletedAction('Der Screenshot wurde soeben gesendet.')).toBe(true)
        expect(responseClaimsCompletedAction('Ich habe die Datei gerade erstellt.')).toBe(true)
        expect(responseClaimsCompletedAction('Dafür müsste ich zuerst einen Screenshot erstellen.')).toBe(false)
    })

    it('a switched state is a completion claim (Alltags-Bank c05), ordinary sentences are not', () => {
        expect(responseClaimsCompletedAction('Die Drucker-Steckdose ist jetzt an.')).toBe(true)
        expect(responseClaimsCompletedAction('Das Licht ist nun wieder aus!')).toBe(true)
        expect(responseClaimsCompletedAction('Die Lampen sind jetzt eingeschaltet')).toBe(true)
        expect(responseClaimsCompletedAction('Ich habe die Steckdose eingeschaltet.')).toBe(true)
        expect(responseClaimsCompletedAction('Das ist jetzt aus meiner Sicht klar.')).toBe(false)
        expect(responseClaimsCompletedAction('Das ist jetzt ein guter Moment für eine Pause.')).toBe(false)
        expect(responseClaimsCompletedAction('Soll ich die Steckdose einschalten?')).toBe(false)
        expect(responseClaimsCompletedAction('Mir geht es gut, danke!')).toBe(false)
    })

    it('returns an explicit non-success response without evidence', () => {
        expect(honestNoToolResponse('screenshot')).toContain('keine Bilddatei übertragen')
        expect(honestNoToolResponse('device-action')).toContain('nichts verändert')
    })
})
