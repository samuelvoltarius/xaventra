import { describe, expect, it } from 'vitest'
import { TelegramAdapter } from './telegram.js'

// Alltags-Bank Nebenbefund 21.12.: the per-chat queue kept every chat's entry forever.
describe('Telegram message queue per chat', () => {
    const settle = () => new Promise(resolve => setTimeout(resolve, 0))

    it('keeps order and removes the chat entry once the queue is empty', async () => {
        const adapter = new TelegramAdapter({ token: 'fixture', allowFrom: [], verifyAuthority: async () => true }) as any
        const order: string[] = []
        adapter.enqueueMessage('700000001', async () => { await settle(); order.push('a') })
        adapter.enqueueMessage('700000001', async () => { order.push('b') })
        expect(adapter.messageQueue.has('700000001')).toBe(true)
        for (let i = 0; i < 10; i++) await settle()
        expect(order).toEqual(['a', 'b'])
        expect(adapter.messageQueue.has('700000001')).toBe(false)
    })

    it('a failing handler neither blocks the next one nor leaves the entry behind', async () => {
        const adapter = new TelegramAdapter({ token: 'fixture', allowFrom: [], verifyAuthority: async () => true }) as any
        const order: string[] = []
        adapter.enqueueMessage('700000002', async () => { throw new Error('kaputt') })
        adapter.enqueueMessage('700000002', async () => { order.push('weiter') })
        for (let i = 0; i < 10; i++) await settle()
        expect(order).toEqual(['weiter'])
        expect(adapter.messageQueue.has('700000002')).toBe(false)
    })
})
