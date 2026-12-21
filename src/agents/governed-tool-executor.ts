import { authorizeToolExecution, isGovernedReadOnlyRun, ToolAuthorizationError } from './tool-authorization.js'
import type { ExecutionKernel } from '../core/execution-kernel.js'
import { assertMissionFenceForContent, executionScopeForContent, makeIdempotencyKey,
    prepareToolCompensation, deriveToolCompensation, type IdempotencyStore } from '../core/execution-control.js'
import { withSpan } from '../infra/telemetry.js'
import { guardToolEffect } from '../mesh/fence.js'

export interface GovernedToolExecutorOptions {
    kernel: ExecutionKernel
    store: IdempotencyStore
    userId: string
    authUserId: string
    channel: string
    content: string
    workspaceId?: string
    internal: boolean
    isBlocked: () => boolean
    block: (awaitingApproval: boolean) => void
    execute: (name: string, args: Record<string, unknown>) => Promise<unknown>
    record: (callId: string, metadata: { idempotencyKey: string; executionInputHash: string }) => void
}

/** Extracted unchanged effect boundary. Planner/SDK output never grants authority. */
export function createGovernedToolExecutor(options: GovernedToolExecutorOptions) {
    const { kernel, store, userId, authUserId, channel, content, workspaceId } = options
    const readEpochs = new Map<string, number>()
    return async (name: string, args: Record<string, unknown>, callId?: string, attemptScope?: 'typed-transient-retry') => {
        if (options.isBlocked()) throw new ToolAuthorizationError('This run stopped at a policy gate; no alternative action is authorized')
        try {
            args = await authorizeToolExecution(name, args, {
                userId, authUserId, channel, requestText: content,
                governedReadOnly: isGovernedReadOnlyRun({ channel, internal: options.internal, allowedChanges: kernel.contract.allowedChanges }),
            })
        } catch (error) {
            if (error instanceof ToolAuthorizationError) options.block(false)
            throw error
        }
        kernel.assertCanExecute(name)
        await assertMissionFenceForContent(content)
        // CL-07: every tool with an effect needs a live Main fence, not only
        // mission content (observe: logged; enforce: FenceError).
        await guardToolEffect(name, { live: true })
        const idempotencyRunId = executionScopeForContent(content, kernel.contract.id)
        const baseScope = attemptScope ? `${idempotencyRunId}:${attemptScope}` : idempotencyRunId
        // 2.92.x Paket B (Analyse D2): a read after a write of the same area is never served from the cache.
        const keyScope = baseScope + readEpochTag(readEpochs, name)
        const key = makeIdempotencyKey(keyScope, name, args)
        const executionInputHash = makeIdempotencyKey('native-input', name, args)
        let execution: { result: unknown; replayed: boolean }
        try {
            execution = await store.executeOnce({
                key, runId: idempotencyRunId, operation: name, inputHash: executionInputHash,
                compensate: prepareToolCompensation(name, args),
                deriveCompensation: result => deriveToolCompensation(name, args, result),
                execute: () => withSpan('nova.tool.execute', {
                    'nova.tool.name': name, 'nova.channel': channel, 'nova.run.id': idempotencyRunId,
                }, async () => {
                    const { withExecutionPolicyContext } = await import('../core/lifecycle-policy.js')
                    const approvalNotes: string[] = []
                    const effectGate = { tool: name, passed: false }
                    const result = await withExecutionPolicyContext({ runId: idempotencyRunId, contractId: kernel.contract.id,
                        userId, authUserId, channel, nodeId: process.env.NOVA_NODE_ID, workspaceId, approvalNotes, effectGate }, async () => {
                        // 2.92.x Paket B: the one effect gate (Nie-Liste hard, owner code where
                        // needed) runs here, before any handler, for every call of this run.
                        const { effectGateRefusal } = await import('../tools/effect-gate.js')
                        const refusal = await effectGateRefusal(name, args)
                        if (refusal !== null && refusal !== undefined) return refusal
                        effectGate.passed = true
                        return options.execute(name, args)
                    })
                    return withApprovalNotes(result, approvalNotes)
                }),
            })
        } finally {
            bumpReadEpochs(readEpochs, name)
        }
        const value = execution.result as any
        if (value && typeof value === 'object' && value.blocked === true) {
            options.block(value.awaitingApproval === true)
            throw new ToolAuthorizationError(String(value.error || 'Tool blocked by policy'))
        }
        if (callId) options.record(callId, { idempotencyKey: key, executionInputHash })
        return execution.replayed ? markReplayed(execution.result) : execution.result
    }
}

/** 2.90.x: a call that ran on a remembered approval says so in its result
 * (`gemerkteFreigabe`), so the answer can name it; other results stay as they are. */
export function withApprovalNotes(result: unknown, notes: readonly string[]): unknown {
    if (!notes.length) return result
    const gemerkteFreigabe = notes.join('\n')
    if (result && typeof result === 'object' && !Array.isArray(result)) return { ...(result as Record<string, unknown>), gemerkteFreigabe }
    return { result, gemerkteFreigabe }
}

const REMEMBERED_NOTE = /📌 gemerkte Freigabe \[(f-[a-f0-9]{8})\] für (.{1,180}?) — ohne Code ausgeführt/g

/** 2.90.x: the answer always names a remembered approval this turn used (never left to the model). */
export function appendApprovalNotes(reply: string, executions: ReadonlyArray<{ result?: unknown; success?: boolean }>): string {
    const seen = new Map<string, string>()
    for (const execution of executions || []) {
        if (execution?.success === false) continue
        for (const match of String(execution?.result ?? '').matchAll(REMEMBERED_NOTE)) seen.set(match[1], match[2])
    }
    const lines = [...seen].filter(([id]) => !String(reply || '').includes(id))
        .map(([id, target]) => `📌 Gemerkte Freigabe genutzt: ${target} [${id}] — widerrufen: /freigaben widerruf ${id}`)
    return lines.length ? `${String(reply || '').trimEnd()}\n\n${lines.join('\n')}` : reply
}

/** A result served from the idempotency cache must never look like a fresh
 * effect. Object results keep their fields and gain `replayed: true,
 * executedNow: false`; any other value (string, number, null, array) is
 * wrapped as `{ result, replayed: true, executedNow: false }`. */
export function markReplayed(result: unknown): Record<string, unknown> {
    if (result && typeof result === 'object' && !Array.isArray(result)) {
        return { ...(result as Record<string, unknown>), replayed: true, executedNow: false }
    }
    return { result, replayed: true, executedNow: false }
}

// ---------------------------------------------------------------------------
// 2.92.x Paket B (Analyse D2): read cache after a write. Reads of an area
// (Home Assistant, files, printer, processes, Docker) carry the area's write
// epoch in their idempotency key; every write of the area — and every free
// command (shell, SSH, Python), which can change anything — raises it. So the
// read-back after switching is executed again instead of returning the old
// state from the cache, while a repeated read without a write in between still
// replays and a repeated write keeps its own (unchanged) key.
// ---------------------------------------------------------------------------

const READ_AREAS: Readonly<Record<string, readonly string[]>> = Object.freeze({
    hass_get: ['hass'], hass_list: ['hass'], hass_status: ['hass'],
    read_file: ['fs'], list_directory: ['fs'], read_document: ['fs'], find_files: ['fs'], file_to_base64: ['fs'],
    code_search: ['fs'], code_outline: ['fs'],
    printer_status: ['printer'], printer_info: ['printer'], printer_files: ['printer'],
    process_list: ['proc'], service_status: ['proc'],
    docker_ps: ['docker'], docker_status: ['docker'], docker_logs: ['docker'],
})

const WRITE_AREAS: Readonly<Record<string, readonly string[]>> = Object.freeze({
    hass_turn_on: ['hass'], hass_turn_off: ['hass'], hass_toggle: ['hass'], hass_service: ['hass'],
    write_file: ['fs'], delete_file: ['fs'],
    printer_start: ['printer'], printer_print: ['printer'], printer_pause: ['printer'], printer_resume: ['printer'],
    printer_cancel: ['printer'], printer_gcode: ['printer'],
    process_kill: ['proc'], docker_control: ['docker', 'proc'],
    run_command: ['*'], ssh_command: ['*'], execute_python: ['*'], code_runtime_run: ['*'], mission_workspace_run: ['*'],
})

/** Key suffix of a read: the write epochs of its areas ('' when nothing was written yet). */
export function readEpochTag(epochs: ReadonlyMap<string, number>, name: string): string {
    const areas = READ_AREAS[name]
    if (!areas) return ''
    const parts = ['*', ...areas].map(area => [area, epochs.get(area) || 0] as const).filter(([, epoch]) => epoch > 0)
    return parts.length ? `:read@${parts.map(([area, epoch]) => `${area}=${epoch}`).join(',')}` : ''
}

/** After a write (done, refused or failed — the order of calls is what counts) its areas get a new epoch. */
export function bumpReadEpochs(epochs: Map<string, number>, name: string): void {
    for (const area of WRITE_AREAS[name] || []) epochs.set(area, (epochs.get(area) || 0) + 1)
}
