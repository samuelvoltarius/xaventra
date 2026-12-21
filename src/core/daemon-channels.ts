/**
 * Nova Daemon - Channel Starters
 *
 * Extracted from daemon.ts: startTelegram, startWhatsApp, startDiscord, startDashboard
 *
 * These functions initialise each communication channel and wire up message routing
 * through the unified handleMessage pipeline. They are kept in a separate module to
 * keep daemon.ts focused on orchestration / layer initialisation rather than
 * per-channel boot logic.
*/

import { logRuntimeEvent } from './runtime-event-log.js'
import { TelegramPresentationSession } from '../channels/telegram-presentation.js'
import { createSingleFlight } from './single-flight.js'
import { ReplyDeliveryError } from './reply-delivery-error.js'

// ============================================
// Types
// ============================================

/** Minimal slice of NovaConfig that the channel starters need. */
export interface ChannelStarterConfig {
    channels: {
        telegram?: { enabled: boolean; token: string; allowFrom?: string[] }
        whatsapp?: { enabled: boolean; authPath?: string }
        discord?: { enabled: boolean; token?: string; allowFrom?: string[]; guildId?: string }
        cli?: { enabled: boolean }
    }
    dashboard?: { enabled: boolean; host?: string; port: number; password?: string; publicHosts?: string[] }
}

/**
 * The mutable runtime-state object that the channel starters write their adapter
 * instances into so the rest of the daemon can access them.
 */
export interface ChannelsState {
    channels: {
        telegram: any
        whatsapp: any
        discord: any
    }
    [key: string]: any
}

/**
 * Unified message handler signature — matches handleMessage() in daemon.ts.
 */
export type MessageHandler = (
    channel: string,
    from: string,
    content: string,
    replyFn: (msg: string) => Promise<void>,
    image?: { data: string; mimeType: string },
    execution?: import('./message-pipeline.js').MessageExecutionOptions,
    /** Transport facts of this message; chatId is the real conversation id. */
    messageContext?: import('./message-pipeline.js').MessageContext,
) => Promise<void>

/** Globally unique queue/dedup key for a Telegram inbound message. The adapter
 * already provides `tg-update:<update_id>` or `tg:<chat>:<message_id>`; a bare
 * message_id (only unique per chat) is scoped by chat here. */
export function telegramQueueKey(msg: { id?: unknown }, chatId: unknown): string {
    const raw = msg?.id === undefined || msg?.id === null ? '' : String(msg.id)
    if (raw.startsWith('tg:') || raw.startsWith('tg-update:')) return raw
    return `tg:${String(chatId ?? 'unknown')}:${raw || `local-${Date.now()}`}`
}

/**
 * 2.89 Paket E: transport facts of a WhatsApp/Discord message. A group message
 * carries the group (or channel) id as chatId, so the pipeline treats it as a
 * group (no owner projects, no rules, no private learning). A direct message
 * keeps the sender as chat — Discord also sets a DM channel id as groupId, so
 * only `isGroup` decides.
 */
export function adapterMessageContext(msg: { from?: unknown; isGroup?: unknown; groupId?: unknown }): import('./message-pipeline.js').MessageContext | undefined {
    const groupId = String(msg?.groupId ?? '').trim()
    if (msg?.isGroup === true && groupId) return { chatId: groupId }
    const from = String(msg?.from ?? '').trim()
    return from ? { chatId: from } : undefined
}

/** Retry interval for inbound updates deferred because authority could not be verified. */
export const TELEGRAM_AUTHORITY_RETRY_MS = 15_000

export async function verifyTelegramAuthority(
    verify?: (service: string) => Promise<boolean>,
): Promise<boolean> {
    const checker = verify || (await import('../mesh/leader-election.js')).verifyLiveServiceLeadership
    if (!(await checker('nova-main'))) return false
    return checker('telegram')
}

/**
 * 2.89 Paket E: the card loop (expiry, re-delivery, sync, guided tick) belongs to
 * the Main, not to Telegram. Started by the Main control plane and — as before —
 * by the Telegram channel; idempotent, never on a worker (checked inside).
 */
export function startOwnerCardLoop(): void {
    if (process.env.NOVA_NO_SIDE_EFFECTS === '1') return
    void import('./approval-card-sources.js').then(module => module.startApprovalCardLoop())
        .catch(error => console.warn(`[Knopf-Karten] Schleife nicht gestartet: ${String((error as Error)?.message || error).slice(0, 160)}`))
}

// ============================================
// Telegram Channel
// ============================================

const startTelegramFlight = createSingleFlight<ChannelsState>()

export function startTelegram(
    config: ChannelStarterConfig['channels']['telegram'],
    messageHandler: MessageHandler,
    state: ChannelsState,
): Promise<void> {
    return startTelegramFlight(state, async () => {
        // Main and Telegram takeover timers may fire together. Their shared
        // startup must finish before either timer can create another poller.
        if (state.channels.telegram) return
        await startTelegramOnce(config, messageHandler, state)
    })
}

async function startTelegramOnce(
    config: ChannelStarterConfig['channels']['telegram'],
    messageHandler: MessageHandler,
    state: ChannelsState,
): Promise<void> {
    // Edge nodes must NOT run Telegram — only one bot instance per token allowed!
    const nodeOnly = process.env.NOVA_NODE_ONLY === 'true'
    const telegramMode = process.env.NOVA_TELEGRAM_MODE || (nodeOnly ? 'disabled' : 'primary')
    if (process.env.NOVA_NO_TELEGRAM === 'true' || telegramMode === 'disabled' || (nodeOnly && telegramMode !== 'standby')) {
        console.log('[Nova] Telegram übersprungen (Modus: disabled)')
        return
    }

    // Do not acquire the shared lease when this node cannot start the bot.
    // 2.88 succession: a main-eligible node without its own token may still
    // take over; the token comes from the secret vault once it is the
    // legitimate Main (never earlier).
    const { successionCanProvide } = await import('../mesh/succession-runtime.js')
    const tokenFromVault = !config?.token && config?.enabled !== false && successionCanProvide('TELEGRAM_BOT_TOKEN')
    if ((!config?.enabled || !config.token) && !tokenFromVault) {
        console.log('[Nova] Telegram nicht konfiguriert')
        return
    }

    const { shouldStartExclusiveService, watchForServiceLeadership, onLeadershipLost, stopLeaseRenewal, MAIN_SERVICE } = await import('../mesh/leader-election.js')
    // Telegram follows the canonical control-plane Main. This prevents a node
    // from becoming channel owner merely because its independent Telegram
    // lease happened to expire first.
    if (!(await shouldStartExclusiveService(MAIN_SERVICE))) {
        watchForServiceLeadership(MAIN_SERVICE, () => startTelegram(config, messageHandler, state))
        return
    }
    if (!(await shouldStartExclusiveService('telegram'))) {
        watchForServiceLeadership('telegram', () => startTelegram(config, messageHandler, state))
        return
    }

    // A promoted standby may expose Telegram only after restoring the shared
    // channel state, governed memories/tombstones and durable message queue.
    let failoverMessages: Array<{ id: string; chatId: string; from: string; content: string; channel: string }> = []
    try {
        const { isHaStateAvailable, hydrateChannelState } = await import('./ha-state.js')
        const available = await isHaStateAvailable()
        if (!available && telegramMode === 'standby') {
            console.warn('[Nova] Telegram-Übernahme blockiert: gemeinsamer HA-Zustand nicht erreichbar')
            stopLeaseRenewal('telegram')
            watchForServiceLeadership('telegram', () => startTelegram(config, messageHandler, state))
            return
        }
        if (available) {
            const [{ hydrateSharedMessageQueue }, { syncFederatedMemoryOnce }] = await Promise.all([
                import('../channels/message-queue.js'),
                import('../layers/L22-federated-memory.js'),
            ])
            await hydrateChannelState('Telegram', state)
            const [queueState] = await Promise.all([
                hydrateSharedMessageQueue(),
                syncFederatedMemoryOnce(),
            ])
            failoverMessages = queueState.pending
            console.log(`[Nova] HA-Zustand hydriert: ${failoverMessages.length} offene Nachricht(en)`)
        }
    } catch (error) {
        if (telegramMode === 'standby') {
            console.warn(`[Nova] Telegram-Übernahme blockiert: HA-Hydrierung fehlgeschlagen (${error})`)
            stopLeaseRenewal('telegram')
            watchForServiceLeadership('telegram', () => startTelegram(config, messageHandler, state))
            return
        }
        console.warn(`[Nova] HA-Hydrierung übersprungen: ${error}`)
    }

    let botToken = config?.token || ''
    if (!botToken) {
        const { waitForSuccessionMain, getSuccessionSecret } = await import('../mesh/succession-runtime.js')
        await waitForSuccessionMain()
        botToken = getSuccessionSecret('TELEGRAM_BOT_TOKEN') || ''
        if (!botToken) {
            console.warn('[Nova] Telegram wartet: Schlüssel ist auf diesem Main noch nicht freigegeben')
            stopLeaseRenewal('telegram')
            watchForServiceLeadership(MAIN_SERVICE, () => startTelegram(config, messageHandler, state))
            return
        }
    }

    const { createTelegramAdapter } = await import('../channels/telegram.js')
    // Loaded before the adapter exists so the poll listener can persist
    // synchronously (before the update is acknowledged by the next poll).
    const inboundQueue = await import('../channels/message-queue.js').catch(() => null)

    // Updates whose authority check failed stay `pending` in the durable queue
    // and are retried here; if this adapter is retired they remain queued for
    // the successor (HA hydrate) or the next startup drain.
    const deferredInbound = new Map<string, any>()
    let deferredTimer: ReturnType<typeof setTimeout> | undefined
    let inboundClosed = false
    const inFlight = new Set<string>()

    const adapter = createTelegramAdapter({
        token: botToken,
        allowFrom: config.allowFrom || [],
        groupPolicy: 'mention-only',
        verifyAuthority: verifyTelegramAuthority,
        persistInbound: inboundQueue
            ? (entry: { id: string; chatId: string; from: string; content: string }) => {
                inboundQueue.logIncoming({ ...entry, channel: 'Telegram' })
            }
            : undefined,
    })

    const scheduleDeferredInbound = (): void => {
        if (deferredTimer || inboundClosed) return
        deferredTimer = setTimeout(() => {
            deferredTimer = undefined
            if (inboundClosed) { deferredInbound.clear(); return }
            const batch = [...deferredInbound.values()]
            deferredInbound.clear()
            void (async () => {
                for (const message of batch) {
                    try { await handleInbound(message) } catch { /* retry bookkeeping happens inside */ }
                }
            })()
        }, TELEGRAM_AUTHORITY_RETRY_MS)
        if ((deferredTimer as any).unref) (deferredTimer as any).unref()
    }

    const handleInbound = async (msg: any): Promise<void> => {
        const processingStartedAt = Date.now()
        const chatId = msg.to || msg.groupId || msg.from

        // ---- Persistent Message Queue: persist BEFORE the authority check ----
        const msgId = telegramQueueKey(msg, chatId)
        logRuntimeEvent({ event: 'telegram.message.received', channel: 'Telegram', userId: String(msg.from), messageId: msgId })
        let queue: typeof import('../channels/message-queue.js') | null = inboundQueue
        let processable = true
        try {
            queue ||= await import('../channels/message-queue.js')
            // Idempotent: a no-op when the adapter already persisted this update.
            queue.logIncoming({ id: msgId, chatId: String(chatId), from: String(msg.from), content: msg.content, channel: 'Telegram' })
            processable = queue.isMessageProcessable(msgId)
        } catch { queue = null /* queue optional */ }
        if (!processable || inFlight.has(msgId)) {
            logRuntimeEvent({ event: 'telegram.message.duplicate', channel: 'Telegram', userId: String(msg.from), messageId: msgId, success: true })
            return
        }

        if (!(await verifyTelegramAuthority())) {
            // Never drop an acknowledged update: keep it pending and retry.
            console.warn(`[Nova Telegram] Eingang ${msgId} zurückgestellt: Main-/Telegram-Lease nicht live verifizierbar`)
            logRuntimeEvent({ event: 'telegram.message.deferred', channel: 'Telegram', userId: String(msg.from), messageId: msgId, success: false })
            if (!inboundClosed) {
                deferredInbound.set(msgId, msg)
                scheduleDeferredInbound()
            }
            return
        }

        inFlight.add(msgId)
        // Store last active chat ID on global state for dynamic resolution
        // Live-Statuskarte: one message per task, edited, finished with ✅/❌.
        const presentation = new TelegramPresentationSession(adapter as any, String(chatId), { statusCard: true })
        try {
            if (chatId && (globalThis as any).__novaState) {
                (globalThis as any).__novaState.lastActiveChatId = chatId
                ;(globalThis as any).__novaState.lastActiveUserId = String(msg.from)
                state.lastActiveChatId = String(chatId)
                state.lastActiveUserId = String(msg.from)
                // Store as adminChatId so heartbeat always has a target
                if (!(globalThis as any).__novaState.adminChatId) {
                    (globalThis as any).__novaState.adminChatId = chatId
                    state.adminChatId = String(chatId)
                    console.log(`[Nova] Admin chatId gespeichert: ${chatId}`)
                }
                const { publishChannelState } = await import('./ha-state.js')
                void publishChannelState('Telegram', {
                    lastActiveChatId: String(chatId),
                    adminChatId: String((globalThis as any).__novaState.adminChatId || chatId),
                    lastActiveUserId: String(msg.from),
                }).catch(() => { /* local channel remains available */ })
            }

            const { awaitRuntimeReady } = await import('./runtime-readiness.js')
            if (!(globalThis as any).__novaState?.runtimeReady) {
                console.log(`[Nova Telegram] ⏸ Nachricht ${msgId} persistent gepuffert — warte auf runtimeReady`)
            }
            await awaitRuntimeReady()
            queue?.markProcessing(msgId)
            await messageHandler('Telegram', msg.from, msg.content, async (reply) => {
                if (!(await verifyTelegramAuthority())) {
                    throw new Error('Telegram reply fenced: Main-/Telegram-Lease ist nicht mehr gültig')
                }
                const delivery = await presentation.deliver(reply)
                logRuntimeEvent({ event: 'telegram.reply.sent', channel: 'Telegram', userId: String(msg.from), messageId: msgId, success: true, detail: delivery })
            }, msg.image, undefined, { chatId: String(chatId), onRunOutcome: outcome => presentation.setRunOutcome(outcome) })
            await presentation.clearProgress()
            queue?.markDone(msgId)
            logRuntimeEvent({ event: 'telegram.message.completed', channel: 'Telegram', userId: String(msg.from), messageId: msgId, success: true, durationMs: Date.now() - processingStartedAt })
        } catch (err) {
            // Status card: ❌ instead of a silent removal (clearProgress would mark ✅).
            // 2.89.4: the abort line carries one honest reason, never a bare „Abgebrochen".
            const abortReason = String((err as Error)?.message || err).replace(/\s+/g, ' ').slice(0, 200)
            await (typeof presentation.finishProgress === 'function' ? presentation.finishProgress(false, abortReason) : presentation.clearProgress())
                .catch(() => { /* best effort after failure */ })
            // Delivery may already have happened. Never rerun tools/inference
            // merely because the transport acknowledgment was ambiguous.
            if (err instanceof ReplyDeliveryError) queue?.markFailed(msgId)
            else queue?.incrementRetry(msgId)
            logRuntimeEvent({ event: 'telegram.message.failed', channel: 'Telegram', userId: String(msg.from), messageId: msgId, success: false, durationMs: Date.now() - processingStartedAt, detail: String(err).slice(0, 500) })
            throw err
        } finally {
            inFlight.delete(msgId)
        }
    }

    adapter.onMessage(handleInbound)

    const closeInbound = (): void => {
        inboundClosed = true
        if (deferredTimer) clearTimeout(deferredTimer)
        deferredTimer = undefined
        deferredInbound.clear()
    }

    try {
        await adapter.connect()
        if (!(await verifyTelegramAuthority())) {
            closeInbound()
            await adapter.disconnect?.()
            stopLeaseRenewal('telegram')
            watchForServiceLeadership(MAIN_SERVICE, () => startTelegram(config, messageHandler, state))
            return
        }
    } catch (error) {
        closeInbound()
        await adapter.disconnect?.().catch(() => {})
        stopLeaseRenewal('telegram')
        watchForServiceLeadership('telegram', () => startTelegram(config, messageHandler, state))
        logRuntimeEvent({ event: 'telegram.connection.failed', channel: 'Telegram', success: false, detail: String(error).slice(0, 500) })
        throw error
    }
    state.channels.telegram = adapter
    // Knopf-Karten (CL-10): only the Main with live Telegram authority delivers;
    // every tick re-checks the authority, workers never start the loop.
    if (process.env.NOVA_NO_SIDE_EFFECTS !== '1') {
        // 2.89: the loop also starts with the Main control plane (daemon.ts), without Telegram; idempotent.
        startOwnerCardLoop()
        // Planner (CL-09) speaks through this one port: briefings as text,
        // "fragen" thoughts as Knopf-Karten. Each delivery re-checks authority.
        void Promise.all([import('../planner/index.js'), import('./planner-card-bridge.js')])
            .then(([planner, bridge]) => planner.setPlannerDeliveryPort(bridge.createPlannerTelegramPort(adapter as any)))
            .catch(() => { /* optional */ })
    }
    let retired = false
    let removeTelegramLost: (() => void) | undefined
    let removeMainLost: (() => void) | undefined
    const retire = async (service: string) => {
        if (retired) return
        retired = true
        closeInbound()
        removeTelegramLost?.()
        removeMainLost?.()
        // A callback from an older adapter must never fence its replacement.
        if (state.channels.telegram !== adapter) return
        stopLeaseRenewal('telegram')
        try {
            await adapter.disconnect?.()
        } finally {
            if (state.channels.telegram === adapter) state.channels.telegram = null
            watchForServiceLeadership(service, () => startTelegram(config, messageHandler, state))
        }
    }
    removeTelegramLost = onLeadershipLost('telegram', () => retire('telegram'))
    removeMainLost = onLeadershipLost(MAIN_SERVICE, () => retire(MAIN_SERVICE))
    const initialChatId = config.allowFrom?.[0]
        || (globalThis as any).__novaState?.lastActiveChatId
        || (globalThis as any).__novaState?.adminChatId
    if (initialChatId) {
        state.lastActiveChatId ||= String(initialChatId)
        state.adminChatId ||= String(initialChatId)
        const globalState = (globalThis as any).__novaState
        if (globalState) {
            globalState.lastActiveChatId ||= String(initialChatId)
            globalState.adminChatId ||= String(initialChatId)
        }
        const { publishChannelState } = await import('./ha-state.js')
        const mirrored = await publishChannelState('Telegram', {
            lastActiveChatId: String(initialChatId),
            adminChatId: String(initialChatId),
            lastActiveUserId: state.lastActiveUserId || globalState?.lastActiveUserId || null,
        }).catch(() => false)
        logRuntimeEvent({
            event: 'telegram.connection.ready',
            channel: 'Telegram',
            success: true,
            detail: mirrored ? 'ha-state-mirrored' : 'ha-state-mirror-failed',
        })
    }
    console.log(`[Nova] ✓ Telegram verbunden: @${adapter.getUsername()}`)
    void sendSuccessionMoveNotice(adapter, state).catch(() => { /* best effort */ })

    if (failoverMessages.length > 0) {
        const existing = Array.isArray(state._pendingReplayMessages) ? state._pendingReplayMessages : []
        const merged = new Map<string, any>()
        for (const message of [...existing, ...failoverMessages]) merged.set(message.id, message)
        state._pendingReplayMessages = [...merged.values()]

        // During a late promotion the normal startup drain has already passed.
        if ((globalThis as any).__novaState?.runtimeReady) {
            const pending = state._pendingReplayMessages
            delete state._pendingReplayMessages
            void (async () => {
                const queue = await import('../channels/message-queue.js')
                for (const message of pending) {
                    if (!queue.isMessageProcessable(message.id)) continue
                    try {
                        if (!(await verifyTelegramAuthority())) break
                        queue.markProcessing(message.id)
                        await messageHandler(message.channel, message.from, message.content, async reply => {
                            if (!(await verifyTelegramAuthority())) throw new Error('Telegram replay fenced')
                            await (adapter.send as any)({ to: message.chatId, content: reply })
                        }, undefined, undefined, { chatId: message.chatId ? String(message.chatId) : undefined })
                        queue.markDone(message.id)
                    } catch {
                        queue.incrementRetry(message.id)
                    }
                }
            })()
        }
    }

    // Startup greeting is handled by the System-Report below (line ~1921)
    // which includes version, model, AND node health — no duplicate messages

    // Wire up reminder notifications
    try {
        const { setReminderNotifyCallback, setReminderWakeupCallback, initReminders } = await import('../tools/reminder-tool.js')
        setReminderNotifyCallback(async (userId, channel, message) => {
            if (!(await verifyTelegramAuthority())) {
                // CL-07: throw instead of return, so the reminder is NOT marked
                // fired and deleted; it stays pending for the fenced Main.
                const { FenceError } = await import('../mesh/fence.js')
                throw new FenceError('telegram', 'no live Main/Telegram authority', 'reminder:notify')
            }
            // Resolve the actual Telegram chat ID dynamically
            // userId might be "Sample" (username), but Telegram needs numeric chatId
            let chatId = userId

            // If userId is not numeric, find the real chatId from all sources
            if (!/^\d+$/.test(userId)) {
                chatId = config?.allowFrom?.[0]
                    || adapter?.getLastActiveChat?.()
                    || (globalThis as any).__novaState?.lastActiveChatId
                    || userId
            }

            console.log(`[Reminder] 📨 Sending to ${chatId} (original userId: ${userId}): ${message.slice(0, 60)}...`)

            try {
                // Try direct bot API first (most reliable)
                if ((adapter as any)?.bot) {
                    await (adapter as any).bot.sendMessage(chatId, message, { parse_mode: 'Markdown' }).catch(async () => {
                        // Markdown failed, try plain
                        await (adapter as any).bot.sendMessage(chatId, message)
                    })
                    console.log(`[Reminder] ✅ Sent successfully to ${chatId}`)
                } else {
                    // Fallback to adapter.send
                    await (adapter.send as any)({
                        to: chatId,
                        content: message,
                    })
                }
            } catch (err) {
                console.error(`[Reminder] ❌ Failed to send to ${chatId}: ${err}`)
                // Last resort: try sendProactive
                try {
                    await adapter.sendProactive?.(message)
                } catch { /* give up */ }
            }
        })

        // Wakeup callback — inject reminder into pipeline so Nova acts on it
        setReminderWakeupCallback(async (userId, channel, reminderContent) => {
            if (!(await verifyTelegramAuthority())) {
                console.log('[Reminder] Wakeup unterdrückt: Node besitzt keine live verifizierte Telegram-Autorität')
                return
            }
            let replyTo = config?.allowFrom?.[0]
                || adapter?.getLastActiveChat?.()
                || (globalThis as any).__novaState?.lastActiveChatId

            if (!replyTo) {
                console.log('[Reminder] ⚠ No chatId for wakeup — skipping pipeline injection')
                return
            }

            console.log(`[Reminder] 🧠 Waking Nova via pipeline: ${reminderContent.slice(0, 60)}...`)
            try {
                await messageHandler('Telegram', userId || 'System', reminderContent, async (reply) => {
                    if (!(await verifyTelegramAuthority())) return
                    try {
                        if ((adapter as any)?.bot) {
                            await (adapter as any).bot.sendMessage(replyTo, reply, { parse_mode: 'Markdown' }).catch(async () => {
                                await (adapter as any).bot.sendMessage(replyTo!, reply)
                            })
                        } else {
                            await (adapter.send as any)({ to: replyTo, content: reply })
                        }
                    } catch { /* non-critical */ }
                }, undefined, { systemAuthored: true })
            } catch (err) {
                console.error(`[Reminder] Wakeup pipeline failed: ${err}`)
            }
        })

        await initReminders() // load only; the planner takes reminders.json over at its start
        console.log('[Nova] ✓ Reminder-Callback registriert (persistent + wakeup)')
    } catch (err) {
        console.log(`[Nova] Reminder-Callback nicht verfügbar: ${err}`)
    }

    // Wire up L15 idle learning notifications
    try {
        const { connectL15NotifyCallback } = await import('../channels/telegram.js')
        await connectL15NotifyCallback()
    } catch (err) {
        console.log(`[Nova] L15 Notify-Callback nicht verfügbar: ${err}`)
    }
}

/**
 * 2.88 succession: after a takeover the new Main says once where it moved
 * ("Ich bin jetzt auf X umgezogen, alles da."). Only with live Telegram
 * authority; the notice is consumed only when a chat is known.
 */
export async function sendSuccessionMoveNotice(
    adapter: any,
    state: ChannelsState,
    verify?: (service: string) => Promise<boolean>,
): Promise<boolean> {
    const globalState = (globalThis as any).__novaState
    const chatId = state.adminChatId || state.lastActiveChatId || globalState?.adminChatId || globalState?.lastActiveChatId
    if (!chatId) return false
    const { takeSuccessionMoveNotice } = await import('../mesh/succession-runtime.js')
    if (!(await verifyTelegramAuthority(verify))) return false
    const notice = takeSuccessionMoveNotice()
    if (!notice) return false
    if (adapter?.bot?.sendMessage) await adapter.bot.sendMessage(String(chatId), notice)
    else await adapter.send({ to: String(chatId), content: notice })
    logRuntimeEvent({ event: 'succession.move.announced', channel: 'Telegram', success: true })
    return true
}

// ============================================
// WhatsApp Channel
// ============================================

export async function startWhatsApp(
    config: ChannelStarterConfig['channels']['whatsapp'],
    messageHandler: MessageHandler,
    state: ChannelsState,
): Promise<void> {
    if (process.env.NOVA_ROLE === 'edge' && process.env.NOVA_MESH_FAILOVER_MAIN === 'false') return
    const { shouldStartExclusiveService, watchForServiceLeadership, onLeadershipLost } = await import('../mesh/leader-election.js')
    if (!(await shouldStartExclusiveService('whatsapp'))) {
        watchForServiceLeadership('whatsapp', () => startWhatsApp(config, messageHandler, state))
        return
    }
    if (!config?.enabled) {
        console.log('[Nova] WhatsApp nicht konfiguriert')
        return
    }

    try {
        const { WhatsAppAdapter } = await import('../channels/whatsapp.js')

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const adapter = new WhatsAppAdapter(config as any)

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        adapter.onMessage(async (msg: any) => {
            await messageHandler('WhatsApp', msg.from, msg.content, async (reply) => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                await (adapter as any).send({
                    channel: 'whatsapp',
                    // In groups `from` is the participant; the answer belongs in the group.
                    to: msg.groupId || msg.from,
                    content: reply,
                })
            }, undefined, undefined, adapterMessageContext(msg))
        })

        await adapter.connect()
        state.channels.whatsapp = adapter
        onLeadershipLost('whatsapp', async () => {
            await adapter.disconnect?.()
            if (state.channels.whatsapp === adapter) state.channels.whatsapp = null
            watchForServiceLeadership('whatsapp', () => startWhatsApp(config, messageHandler, state))
        })
        console.log(`[Nova] ✓ WhatsApp verbunden`)
    } catch (err) {
        console.log(`[Nova] ⚠ WhatsApp nicht verfügbar: ${err}`)
    }
}

// ============================================
// Discord Channel
// ============================================

export async function startDiscord(
    config: ChannelStarterConfig['channels']['discord'],
    messageHandler: MessageHandler,
    state: ChannelsState,
): Promise<void> {
    if (process.env.NOVA_ROLE === 'edge' && process.env.NOVA_MESH_FAILOVER_MAIN === 'false') return
    const { shouldStartExclusiveService, watchForServiceLeadership, onLeadershipLost } = await import('../mesh/leader-election.js')
    if (!(await shouldStartExclusiveService('discord'))) {
        watchForServiceLeadership('discord', () => startDiscord(config, messageHandler, state))
        return
    }
    if (!config?.enabled || !config.token) {
        console.log('[Nova] Discord nicht konfiguriert')
        return
    }

    try {
        const { DiscordAdapter } = await import('../channels/discord.js')

        // The adapter is fail-closed: without allowFrom it ignores everyone.
        const adapter = new DiscordAdapter({
            token: config.token,
            allowFrom: config.allowFrom,
            guildId: config.guildId,
        })

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        adapter.onMessage(async (msg: any) => {
            await messageHandler('Discord', msg.from, msg.content, async (reply) => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                await (adapter as any).send({
                    channel: 'discord',
                    to: msg.groupId || msg.from,
                    content: reply,
                })
            }, undefined, undefined, adapterMessageContext(msg))
        })

        await adapter.connect()
        state.channels.discord = adapter
        onLeadershipLost('discord', async () => {
            await adapter.disconnect?.()
            if (state.channels.discord === adapter) state.channels.discord = null
            watchForServiceLeadership('discord', () => startDiscord(config, messageHandler, state))
        })
        console.log(`[Nova] ✓ Discord verbunden`)
    } catch (err) {
        console.log(`[Nova] ⚠ Discord nicht verfügbar: ${err}`)
    }
}

// ============================================
// Dashboard
// ============================================

export async function startDashboard(
    config: ChannelStarterConfig['dashboard'],
    messageHandler: MessageHandler,
    _state: ChannelsState,
): Promise<void> {
    if (config?.enabled === false) return
    const { shouldStartExclusiveService, watchForServiceLeadership, onLeadershipLost, MAIN_SERVICE } = await import('../mesh/leader-election.js')
    // The Desktop/Dashboard control plane follows the canonical Main just like
    // Telegram. An independent dashboard lease must never turn a worker into
    // an operator endpoint with stale mesh state.
    if (!(await shouldStartExclusiveService(MAIN_SERVICE))) {
        watchForServiceLeadership(MAIN_SERVICE, () => startDashboard(config, messageHandler, _state))
        return
    }
    if (!(await shouldStartExclusiveService('dashboard'))) {
        watchForServiceLeadership('dashboard', () => startDashboard(config, messageHandler, _state))
        return
    }

    // Always try to start new Nova Dashboard
    try {
        const { startDashboard: startNovaDashboard, setNovaMessageHandler } = await import('../dashboard/server.js')
        const url = await startNovaDashboard(config?.port || 3011, config?.host || '127.0.0.1', Array.isArray(config?.publicHosts) ? config.publicHosts : [])

        // Wire up chat handler — routes through unified handleMessage
        setNovaMessageHandler(async (message: string, channel: string) => {
            // Collect the response via a callback
            let response = ''
            // Append every partial reply; overwriting delivered only the last one.
            const replyFn = async (msg: string) => { response = response ? `${response}\n\n${msg}` : msg }

            // Route through the unified handler — gets ALL features automatically:
            // Admin code, slash commands, GraphRAG, Journal, LanceDB, Observer, etc.
            const desktopContext = channel === 'desktop'
                ? (await import('../desktop/desktop-agent-context.js')).getDesktopAgentContext()
                : undefined
            await messageHandler(channel || 'dashboard', desktopContext?.authorizationUserId || 'dashboard', message, replyFn)

            return response || 'Keine Antwort generiert.'
        })

        console.log(`[Nova] ✓ Dashboard: ${url}`)
        console.log(`[Nova]   → L0 Status, Agent Activity, Vector DB Thoughts, Chat ✓`)
        // 2.89.6: the Dashboard is an owner surface, so it also falls with the
        // canonical Main lease — not only with its own dashboard lease. Otherwise
        // a standby could keep serving the owner API after the Main came back.
        const retireDashboard = async (service: string): Promise<void> => {
            const { stopDashboard } = await import('../dashboard/server.js')
            await stopDashboard()
            watchForServiceLeadership(service, () => startDashboard(config, messageHandler, _state))
        }
        onLeadershipLost('dashboard', () => retireDashboard('dashboard'))
        onLeadershipLost(MAIN_SERVICE, () => retireDashboard(MAIN_SERVICE))
    } catch (err) {
        console.log(`[Nova] ⚠ Dashboard nicht verfügbar: ${err}`)

        // A bind failure is not permission to start a different/legacy ingress.
        // The configured endpoint remains unavailable until its cause is fixed.
    }
}
