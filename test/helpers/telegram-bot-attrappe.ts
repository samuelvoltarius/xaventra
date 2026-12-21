/**
 * Bot-API-Attrappe für die Alltags-Testbank (Paket C).
 *
 * Ersetzt die Bibliothek `node-telegram-bot-api` (per `vi.mock` im Test), also eine Ebene UNTER dem
 * echten Adapter `channels/telegram.ts`. Alles darüber läuft echt: `connect()`, `onRawMessage`,
 * Eingangs-Persistenz, `daemon-channels.ts` (Warteschlange, Duplikat-Sperre, Lease-Prüfung),
 * Pipeline, `TelegramPresentationSession` (Statuskarte, Formatierung) und `adapter.send`.
 *
 * Die Attrappe hält fest, was ein Telefon sehen würde: gesendete Nachrichten, ihre letzte Fassung
 * nach `editMessageText`, gelöschte Nachrichten, Knöpfe. Kein Netzaufruf.
 */
import { EventEmitter } from 'node:events'

export interface BotNachricht {
    messageId: number
    chatId: string
    /** Erste Fassung. */
    text: string
    /** Letzte Fassung nach allen Bearbeitungen. */
    aktuell: string
    fassungen: string[]
    geloescht: boolean
    /** Leise gesendet (`disable_notification`): die Live-Statuskarte des Adapters. */
    karte: boolean
    knoepfe: Array<{ text: string; callback_data?: string }>
    seq: number
}

const REGISTRY_KEY = '__alltagBotAttrappen'

function registry(): FakeTelegramBot[] {
    const scope = globalThis as any
    return (scope[REGISTRY_KEY] ||= [])
}

/** Die zuletzt erzeugte Attrappe (der Adapter erzeugt genau eine je `connect()`). */
export function letzteBotAttrappe(): FakeTelegramBot | undefined {
    return registry().at(-1)
}

export function vergissBotAttrappen(): void {
    registry().length = 0
}

let seqCounter = 0

export class FakeTelegramBot extends EventEmitter {
    readonly nachrichten: BotNachricht[] = []
    readonly reaktionen: Array<{ chatId: string; messageId: number }> = []
    readonly rueckfragenAntworten: string[] = []
    /** Die nächsten n `sendMessage`-Aufrufe scheitern wie ein Netzfehler. */
    failNext = 0
    private nextMessageId = 1000
    private polling = false

    constructor(readonly token: string, readonly options: Record<string, unknown> = {}) {
        super()
        registry().push(this)
    }

    // ---- Eingang ---------------------------------------------------------------
    /** Wie node-telegram-bot-api: ein Update an die Listener verteilen. */
    processUpdate(update: any): void {
        if (update?.message) this.emit('message', update.message, {})
        if (update?.callback_query) this.emit('callback_query', update.callback_query)
    }

    // ---- Verbindung ------------------------------------------------------------
    async deleteWebHook(): Promise<boolean> { return true }
    async getMe(): Promise<{ id: number; is_bot: boolean; username: string }> { return { id: 1, is_bot: true, username: 'alltag_test_bot' } }
    async deleteMyCommands(): Promise<boolean> { return true }
    async setMyCommands(): Promise<boolean> { return true }
    async startPolling(): Promise<void> { this.polling = true }
    async stopPolling(): Promise<void> { this.polling = false }
    isPolling(): boolean { return this.polling }

    // ---- Ausgang ---------------------------------------------------------------
    async sendMessage(chatId: string | number, text: string, options: any = {}): Promise<any> {
        if (this.failNext > 0) {
            this.failNext--
            throw Object.assign(new Error('EFATAL: Error: socket hang up (Bot-API-Attrappe)'), { code: 'EFATAL' })
        }
        const messageId = this.nextMessageId++
        const knoepfe = ((options?.reply_markup?.inline_keyboard || []) as any[][]).flat()
            .map(button => ({ text: String(button?.text ?? ''), callback_data: button?.callback_data }))
        this.nachrichten.push({
            messageId, chatId: String(chatId), text: String(text), aktuell: String(text), fassungen: [String(text)],
            geloescht: false, karte: options?.disable_notification === true, knoepfe, seq: ++seqCounter,
        })
        return { message_id: messageId, chat: { id: chatId }, text, date: Math.floor(Date.now() / 1000) }
    }

    async editMessageText(text: string, options: any = {}): Promise<any> {
        const target = this.finde(options?.chat_id, options?.message_id)
        if (!target) throw new Error('Bad Request: message to edit not found')
        target.aktuell = String(text)
        target.fassungen.push(String(text))
        return true
    }

    async editMessageReplyMarkup(markup: any, options: any = {}): Promise<any> {
        const target = this.finde(options?.chat_id, options?.message_id)
        if (target) target.knoepfe = ((markup?.inline_keyboard || []) as any[][]).flat().map(button => ({ text: String(button?.text ?? ''), callback_data: button?.callback_data }))
        return true
    }

    async deleteMessage(chatId: string | number, messageId: string | number): Promise<boolean> {
        const target = this.finde(chatId, messageId)
        if (!target) throw new Error('Bad Request: message to delete not found')
        target.geloescht = true
        return true
    }

    async sendChatAction(): Promise<boolean> { return true }
    async setMessageReaction(chatId: string | number, messageId: number): Promise<boolean> {
        this.reaktionen.push({ chatId: String(chatId), messageId: Number(messageId) })
        return true
    }
    async answerCallbackQuery(_id: string, options: any = {}): Promise<boolean> {
        this.rueckfragenAntworten.push(String(options?.text ?? ''))
        return true
    }
    async sendPhoto(chatId: string | number, _photo: unknown, options: any = {}): Promise<any> {
        return this.sendMessage(chatId, `[Foto] ${String(options?.caption ?? '')}`.trim())
    }
    async sendDocument(chatId: string | number, _doc: unknown, options: any = {}): Promise<any> {
        return this.sendMessage(chatId, `[Datei] ${String(options?.caption ?? '')}`.trim())
    }
    async sendVoice(chatId: string | number): Promise<any> { return this.sendMessage(chatId, '[Sprachnachricht]') }
    async getFile(): Promise<never> { throw new Error('Bot-API-Attrappe: keine Dateien') }

    private finde(chatId: unknown, messageId: unknown): BotNachricht | undefined {
        return this.nachrichten.find(item => item.chatId === String(chatId) && item.messageId === Number(messageId))
    }
}

export default FakeTelegramBot
