/**
 * Effect gate (2.92.x Paket B, Analyse Kern 21.12. P1): the one decision
 * "allow / owner code / never" for the effect tools that had no approval of
 * their own — delete_file, write_file, run_command, ssh_command, process_kill,
 * send_file, mesh_deploy.
 *
 * - **never**: fixed Nie-Liste (code constants, no config, no owner command, no
 *   code lifts it): built-in deny commands (`security/exec-approvals.ts`
 *   `builtinCommandDenial`), secrets, firewall/SSH/Tailscale/sudoers, disk
 *   formatting, DB migrations, deleting backups/rollback, targets from
 *   `core/action-policy.ts` `isNieZiel`, everything outside the workspace for
 *   delete_file/write_file, protected system paths.
 * - **approval**: the existing one-time owner code (`owner-approval.ts`
 *   `ownerApprovalRefusal`, bound to owner + tool + detail; remembered
 *   approvals apply within their limits). The model passes it as `confirm`.
 * - **allow**: everyday work — read-only commands from a fixed allowlist
 *   (single program, no chaining, no redirection), single files in the
 *   workspace, sending files from the workspace or the system temp folder
 *   (Xaventra's screenshots) to the requester.
 *
 * Checked once, centrally, in `agents/governed-tool-executor.ts` before the
 * handler runs (it marks the call as passed in the execution context). Each
 * handler calls `effectGateForHandler` as well, so a path that does not come
 * through the governed executor (mesh guest, legacy registry/CLI) is gated by
 * the same rules instead of running unchecked; a call already passed is not
 * checked twice (a one-time code is consumed once).
 */
import { approvalDetail, ownerApprovalRefusal } from './owner-approval.js'

export type EffectGateDecision =
    | { kind: 'allow' }
    | { kind: 'never'; reason: string }
    | { kind: 'approval'; detail: string }

/** Tools this gate decides for (all others: no decision here). */
export const EFFECT_GATED_TOOLS: ReadonlySet<string> = Object.freeze(new Set([
    'delete_file', 'write_file', 'run_command', 'ssh_command', 'process_kill', 'send_file', 'mesh_deploy',
])) as ReadonlySet<string>

/** Gated tools that can ask for an owner code (they must offer the `confirm` parameter). */
export const EFFECT_GATED_APPROVAL_TOOLS: ReadonlySet<string> = Object.freeze(new Set([
    'delete_file', 'run_command', 'ssh_command', 'process_kill', 'send_file', 'mesh_deploy',
])) as ReadonlySet<string>

const ALLOW: EffectGateDecision = Object.freeze({ kind: 'allow' })
const never = (reason: string): EffectGateDecision => ({ kind: 'never', reason })
const approval = (detail: string): EffectGateDecision => ({ kind: 'approval', detail: approvalDetail(detail) })

// ---------------------------------------------------------------------------
// Commands (run_command, ssh_command)
// ---------------------------------------------------------------------------

/** Chaining, pipes, redirection, substitution, variables, line breaks. */
const SHELL_META = /[;&|<>`$\r\n]/

function commandTokens(command: string): string[] {
    const tokens: string[] = []
    const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(command))) tokens.push(match[1] ?? match[2] ?? match[3] ?? '')
    return tokens
}

type ArgRule = (args: readonly string[]) => boolean
const ANY: ArgRule = () => true
const NONE: ArgRule = args => args.length === 0
const noneOf = (...bad: RegExp[]): ArgRule => args => !args.some(arg => bad.some(pattern => pattern.test(arg)))
const only = (...ok: RegExp[]): ArgRule => args => args.every(arg => ok.some(pattern => pattern.test(arg)))
const sub = (verbs: readonly string[], rest: ArgRule = ANY): ArgRule =>
    args => args.length > 0 && verbs.includes(args[0].toLowerCase()) && rest(args.slice(1))
const oneOf = (...rules: ArgRule[]): ArgRule => args => rules.some(rule => rule(args))

const GIT_READ_FLAGS = noneOf(/^--output/i, /^--ext-diff$/i, /^--exec/i, /^--upload-pack/i, /^-c$/, /^--config/i, /^--open-files-in-pager/i)

/**
 * The fixed allowlist of read-only programs (Paket B: free without a code).
 * Each entry says which arguments keep it read-only. Not here = needs a code.
 */
const READ_ONLY_PROGRAMS: Readonly<Record<string, ArgRule>> = Object.freeze({
    cd: ANY, ls: ANY, dir: ANY, pwd: ANY, whoami: ANY, id: ANY, uptime: ANY, uname: ANY, df: ANY, du: ANY, free: ANY,
    lscpu: ANY, lsblk: ANY, lsusb: ANY, lspci: ANY, nproc: ANY, arch: ANY, sensors: ANY, vmstat: ANY, iostat: ANY,
    w: ANY, who: ANY, tree: ANY, realpath: ANY, readlink: ANY, basename: ANY, dirname: ANY,
    cat: ANY, type: ANY, head: ANY, wc: ANY, stat: ANY, file: ANY, md5sum: ANY, sha1sum: ANY, sha256sum: ANY,
    tail: noneOf(/^-[a-z]*f/i, /^--follow/i, /^--retry/i),
    grep: ANY, egrep: ANY, fgrep: ANY, rg: noneOf(/^--pre/i),
    which: ANY, where: ANY, whereis: ANY, echo: ANY,
    ps: ANY, pgrep: ANY, tasklist: ANY, systeminfo: ANY, ver: ANY, netstat: ANY, ss: ANY, ping: ANY,
    date: noneOf(/^-s/, /^--set/i),
    hostname: only(/^-[IifsAd]$/, /^--(fqdn|short|ip-address|all-ip-addresses|domain)$/),
    arp: only(/^-a$/, /^-n$/),
    ipconfig: only(/^\/all$/i, /^\/displaydns$/i),
    ifconfig: only(/^-a$/),
    ip: args => args.length > 0 && /^(-[a-z0-9]+|a|addr|address|r|route|l|link|n|neigh)$/i.test(args[0])
        && !args.some(arg => /^(add|del|delete|set|flush|change|replace|append|prepend|exec|save|restore)$/i.test(arg)),
    'nvidia-smi': only(/^-L$/, /^-q$/, /^-x$/, /^--list-gpus$/, /^--query-[a-z-]+=\S+$/, /^--format=\S+$/, /^-i$/, /^\d+$/),
    find: noneOf(/^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/i),
    sort: noneOf(/^-o/, /^--output/i),
    systemctl: sub(['status', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-timers', 'list-unit-files', 'show', 'cat']),
    journalctl: noneOf(/^--vacuum/i, /^--rotate$/i, /^--flush$/i, /^--sync$/i, /^--relinquish-var$/i, /^--setup-keys$/i, /^-[a-z]*f$/i, /^--follow$/i),
    git: oneOf(
        sub(['status', 'log', 'diff', 'show', 'rev-parse', 'describe', 'ls-files', 'blame', 'shortlog'], GIT_READ_FLAGS),
        sub(['branch'], only(/^-(a|r|v|vv)$/, /^--(list|all|remotes|show-current)$/)),
        sub(['remote', 'tag'], only(/^-v$/, /^-l$/, /^--list$/)),
    ),
    docker: oneOf(sub(['ps', 'images', 'inspect', 'version', 'info']), sub(['logs'], noneOf(/^-[a-z]*f$/i, /^--follow$/i))),
    pm2: sub(['list', 'ls', 'status', 'describe', 'show', 'jlist', 'prettylist']),
    pip: sub(['list', 'show', 'freeze']), pip3: sub(['list', 'show', 'freeze']),
    npm: sub(['ls', 'list']),
    ufw: sub(['status']),
    tailscale: sub(['status', 'ip', 'version']),
})

const VERSION_PROGRAMS = new Set(['node', 'npm', 'python', 'python3', 'pip', 'pip3', 'git', 'docker', 'java', 'go', 'rustc',
    'cargo', 'dotnet', 'ffmpeg', 'tsc', 'pm2', 'ollama', 'kubectl', 'uv'])
const VERSION_ARG = /^(--version|-v|-V|version)$/

/**
 * Paket B: a command runs without a code only when it is ONE program from the
 * fixed allowlist, called by name (no path: `./ls` could be anything), with
 * read-only arguments, and without chaining, pipes, redirection, variables or
 * substitution. Everything else needs the owner's one-time code.
 */
export function isReadOnlyCommand(command: unknown): boolean {
    const text = String(command ?? '').trim()
    if (!text || text.length > 400 || SHELL_META.test(text)) return false
    const tokens = commandTokens(text)
    if (!tokens.length || /[\\/=]/.test(tokens[0])) return false
    const program = tokens[0].toLowerCase().replace(/\.exe$/, '')
    const args = tokens.slice(1)
    if (VERSION_PROGRAMS.has(program) && args.length === 1 && VERSION_ARG.test(args[0])) return true
    const rule = READ_ONLY_PROGRAMS[program]
    return Boolean(rule && rule(args))
}

/** Secrets are never read, moved or printed — also by a read-only command. */
const SECRET_COMMAND: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
    [/(^|[\s'"=\/\\])\.env(\.[\w-]+)?(?=$|[\s'"\/\\])/i, 'Zugangsdaten (.env)'],
    [/secret|credential|passw|token|private[-_.]?key/i, 'Zugangsdaten'],
    [/(^|[\s'"=\/\\])\.(ssh|gnupg|aws|azure|kube|docker)(?=$|[\s'"\/\\])/i, 'Schlüsselverzeichnis'],
    [/id_(rsa|ed25519|ecdsa|dsa)/i, 'SSH-Schlüssel'],
    [/\.(pem|key|p12|pfx|keystore|jks)(?=$|[\s'"])/i, 'Schlüsseldatei'],
    [/(^|[\s'"=\/\\])auth[^\s'"\/\\]*\.json/i, 'Zugangsdaten (auth*.json)'],
    [/mesh-identity/i, 'Knoten-Identität'],
    [/(^|[\s'"=\/\\])(\.git-credentials|\.netrc|\.npmrc|\.pgpass)(?=$|[\s'"])/i, 'Zugangsdaten'],
    [/(^|[\s'"=\/\\])(xaventra|nova)\.config\.json/i, 'Konfiguration mit Zugangsdaten'],
    [/\/proc\/[^\s\/]+\/environ/i, 'Umgebungsvariablen (Schlüssel)'],
    [/^\s*(env|printenv|set|export\s+-p|(get-childitem|gci|dir|ls)\s+env:)\s*$/i, 'Umgebungsvariablen (Schlüssel)'],
] as const)

/** NIE_EFFEKTE (`core/action-policy.ts`) as command patterns; checked for commands that are not read-only. */
const EFFECT_NEVER_COMMAND: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
    [/\b(ufw|iptables|ip6tables|nft|firewall-cmd)\b/i, 'Firewall'],
    [/sshd_config|authorized_keys|\bssh-keygen\b|\bssh-copy-id\b/i, 'SSH-Konfiguration'],
    [/\btailscaled?\b/i, 'Tailscale'],
    [/sudoers|\bvisudo\b|\b(passwd|chpasswd|usermod|useradd|userdel|groupadd|groupdel)\b/i, 'Benutzer, sudoers oder Zugangsdaten'],
    [/\b(mkfs(\.\w+)?|wipefs|fdisk|sfdisk|parted|shred)\b/i, 'Datenträger formatieren oder überschreiben'],
    [/\bmigrat(e|ion)\b|\bdrop\s+(database|schema)\b|\bdb\s+(push|reset)\b/i, 'DB-Migration oder Datenbank löschen'],
    [/\bsetenforce\s+0\b|\baa-disable\b|\b(stop|disable|mask)\s+(ufw|firewalld|apparmor|fail2ban|sshd?|tailscaled)\b/i, 'Sicherheit abschalten'],
] as const)
const DELETE_VERB = /\b(rm|rmdir|del|erase|rd|unlink|truncate|mv|move|prune|remove-item)\b|(^|\s)--?delete\b/i
const BACKUP_TARGET = /backup|rollback/i

/** Why this command may never run (any role, any code), or null. */
export async function commandNeverReason(command: unknown): Promise<string | null> {
    const text = String(command ?? '')
    if (!text.trim()) return 'leerer Befehl'
    const { builtinCommandDenial } = await import('../security/exec-approvals.js')
    const denied = builtinCommandDenial(text)
    if (denied) return denied
    for (const [pattern, why] of SECRET_COMMAND) if (pattern.test(text)) return `${why} — Secrets werden nie gelesen oder ausgegeben`
    if (isReadOnlyCommand(text)) return null
    for (const [pattern, why] of EFFECT_NEVER_COMMAND) if (pattern.test(text)) return why
    if (DELETE_VERB.test(text) && BACKUP_TARGET.test(text)) return 'Backups oder Rollback löschen'
    return null
}

async function commandDecision(command: unknown, detail: string): Promise<EffectGateDecision> {
    const reason = await commandNeverReason(command)
    if (reason) return never(reason)
    return isReadOnlyCommand(command) ? ALLOW : approval(detail)
}

// ---------------------------------------------------------------------------
// Files (delete_file, write_file, send_file)
// ---------------------------------------------------------------------------

/** Why delete_file may never delete this path, or null. Also checked inside the handler. */
export async function deleteFileNeverReason(raw: unknown): Promise<string | null> {
    if (typeof raw !== 'string' || !raw.trim()) return 'kein Pfad angegeben'
    const { resolveWorkspaceTarget, isProtectedWorkspacePath, isSecretFilePath } = await import('./complete-registry.js')
    const target = resolveWorkspaceTarget(raw)
    if (!target.inside) return 'außerhalb des Arbeitsbereichs'
    if (!target.rel || target.rel === '.') return 'der Arbeitsbereich selbst'
    if (/^\.git(\/|$)/i.test(target.rel)) return 'Git-Verlauf'
    if (isProtectedWorkspacePath(target.rel)) return 'geschützter Systempfad'
    if (isSecretFilePath(target.path, target.root)) return 'Zugangsdaten'
    const { isNieZiel } = await import('../core/action-policy.js')
    if (isNieZiel(target.rel)) return 'Nie-Liste (Zugangsdaten, Backups, Rollback)'
    return null
}

async function deleteFileDecision(args: Record<string, unknown>): Promise<EffectGateDecision> {
    const reason = await deleteFileNeverReason(args.path)
    if (reason) return never(reason)
    const { resolveWorkspaceTarget } = await import('./complete-registry.js')
    const { lstatSync } = await import('node:fs')
    const target = resolveWorkspaceTarget(args.path)
    let isDirectory = false
    try { isDirectory = lstatSync(target.path).isDirectory() } catch { /* missing: the handler reports it */ }
    return isDirectory ? approval(target.rel) : ALLOW
}

async function writeFileDecision(args: Record<string, unknown>): Promise<EffectGateDecision> {
    const { resolveWorkspaceTarget } = await import('./complete-registry.js')
    const target = resolveWorkspaceTarget(args.path)
    // Outside the workspace write_file was and stays refused (stricter than a code).
    if (!target.inside) return never('außerhalb des Arbeitsbereichs')
    const { isNieZiel } = await import('../core/action-policy.js')
    if (isNieZiel(target.rel)) return never('Nie-Liste (Zugangsdaten, Backups, Rollback)')
    return ALLOW
}

async function sendFileDecision(args: Record<string, unknown>): Promise<EffectGateDecision> {
    const raw = String(args.path ?? args.file ?? '')
    if (!raw.trim()) return ALLOW  // the tool reports the missing path itself
    const { resolveWorkspaceTarget, isSecretFilePath, isPathWithin, canonicalPath } = await import('./complete-registry.js')
    const { isNieZiel } = await import('../core/action-policy.js')
    const { tmpdir } = await import('node:os')
    const { basename } = await import('node:path')
    const target = resolveWorkspaceTarget(raw)
    if (isSecretFilePath(target.path, target.root) || isNieZiel(target.inside ? target.rel : target.path)
        || /askpass/i.test(basename(target.path))) {
        return never('Zugangsdaten, Schlüssel oder Backups werden nie verschickt')
    }
    // Xaventra's own output (browser/desktop screenshots, generated files) lives in
    // the workspace or the system temp folder: sending it to the requester is everyday work.
    const temp = tmpdir()
    const inTemp = isPathWithin(temp, target.path) && isPathWithin(canonicalPath(temp), canonicalPath(target.path))
    return target.inside || inTemp ? ALLOW : approval(target.path)
}

// ---------------------------------------------------------------------------
// Processes and deployment
// ---------------------------------------------------------------------------

const PROTECTED_PROCESS = /^(init|systemd|sshd|tailscaled|csrss|wininit|winlogon|lsass|services|smss|node)(\.exe)?$/i
const NEVER_STOP_SERVICE = /vllm|hermes|purebeing|postfix|dovecot|exim/i

function processKillDecision(args: Record<string, unknown>): EffectGateDecision {
    const target = String(args.target ?? '').trim()
    // The handler builds a shell command from the target: nothing but a PID or a plain name.
    if (!/^[A-Za-z0-9._ -]{1,80}$/.test(target)) return never('ungültiges Ziel (nur PID oder Prozessname)')
    if (/^\d+$/.test(target) && (Number(target) <= 1 || Number(target) === process.pid)) return never('System- oder eigener Prozess')
    if (PROTECTED_PROCESS.test(target)) return never('System-/Zugangsdienst oder Xaventra selbst')
    if (NEVER_STOP_SERVICE.test(target)) return never('geschützter Dienst (Nie-Liste)')
    return approval(args.force === true ? `${target} --force` : target)
}

function meshDeployDecision(args: Record<string, unknown>): EffectGateDecision {
    const host = String(args.host ?? '').trim()
    const user = String(args.user || 'root').trim()
    const port = Number(args.port || 22)
    return approval(`${user}@${host}:${port}`)
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** allow / never / approval(detail) for one call. Pure decision, nothing consumed. */
export async function effectGateDecision(name: string, args: Record<string, unknown> = {}): Promise<EffectGateDecision> {
    switch (name) {
        case 'delete_file': return deleteFileDecision(args)
        case 'write_file': return writeFileDecision(args)
        case 'run_command': return commandDecision(args.command, String(args.command ?? ''))
        case 'ssh_command': {
            const host = String(args.host ?? '').trim()
            return commandDecision(args.command, `${host}: ${String(args.command ?? '')}`)
        }
        case 'process_kill': return processKillDecision(args)
        case 'send_file': return sendFileDecision(args)
        case 'mesh_deploy': return meshDeployDecision(args)
        default: return ALLOW
    }
}

/**
 * null = the call may run; otherwise the tool result to return instead (never:
 * object with `neverList: true`; approval missing: the owner-approval text that
 * names the exact `/freigabe` line). Consumes a matching one-time code.
 */
export async function effectGateRefusal(name: string, params: Record<string, unknown> = {}): Promise<unknown | null> {
    if (!EFFECT_GATED_TOOLS.has(name)) return null
    let decision: EffectGateDecision
    try { decision = await effectGateDecision(name, params) } catch (error) {
        return { success: false, error: `❌ ${name}: Prüfung fehlgeschlagen (${String(error).slice(0, 120)}) — nicht ausgeführt.` }
    }
    if (decision.kind === 'allow') return null
    if (decision.kind === 'never') {
        return { success: false, neverList: true,
            // write_file keeps its contract: a refused write is `blocked` (stops the run, as before).
            ...(name === 'write_file' ? { blocked: true, path: String(params.path ?? '') } : {}),
            error: `⛔ ${name}: ${decision.reason} — Nie-Liste, blockiert und nicht ausgeführt. Das hebt auch keine Freigabe auf; wenn es wirklich nötig ist, macht es der Owner selbst.` }
    }
    return ownerApprovalRefusal(params, name, decision.detail)
}

/**
 * Handler side: a call the governed executor already passed (execution
 * context, server-side) is not checked again; any other path is.
 */
export async function effectGateForHandler(name: string, params: Record<string, unknown> = {}): Promise<unknown | null> {
    const { getExecutionPolicyContext } = await import('../core/lifecycle-policy.js')
    const gate = getExecutionPolicyContext().effectGate
    if (gate && gate.tool === name && gate.passed === true) return null
    return effectGateRefusal(name, params)
}
