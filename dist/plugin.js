'use strict'

// ---------------------------------------------------------------------------
// Reboot-Computer (HFS 3 plugin)
//
// Adds a "Reboot Computer" button to the admin logout page and a compact list
// of daily reboot schedules, in the same spirit as Restart-Server.
//
//  * one click reboots immediately: `shutdown.exe /r /t 0 /d p:4:1 [/f]` on
//    Windows, `/sbin/reboot` on Linux (no countdown notice or shutdown comment)
//  * schedules are defined and stored by this plugin itself
//    (storage/schedules.json), independent from Restart-Server
//  * force-close (/f) is a plugin setting (Plugins -> Reboot-Computer -> Options)
//  * storage/BLOCK-REBOOT is an emergency hard block: while that file exists a
//    reboot request is refused and nothing is executed
//
// Coexistence with Restart-Server: separate plugin id, storage, DOM ids, REST
// endpoint prefix and injected script tag.
// ---------------------------------------------------------------------------

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const PLUGIN_ID = 'Reboot-Computer'
const PUBLIC_DIR = path.join(__dirname, 'public')

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const SCHEDULE_TICK_MS = 20000
const MIN_UPTIME_FOR_SCHEDULE = 180000 // no scheduled reboot in the first 3 minutes
const CONFIRM_WORD = 'REBOOT'
const MAX_HISTORY = 40
const MAX_LOG_BYTES = 200 * 1024
const MAX_AUDIT_BYTES = 512 * 1024
const SAFETY_FLAG_NAME = 'BLOCK-REBOOT'

exports.version = 4.3
exports.apiRequired = 13
exports.description = "Adds a 'Reboot Computer' button and daily reboot schedules to the admin logout page. One click asks for confirmation and then reboots the whole computer immediately: shutdown.exe on Windows, /sbin/reboot on Linux."
exports.repo = "hugo529100/hfs-Reboot-Computer"

exports.config = {
    forceApps: {
        type: 'boolean',
        label: 'Force close applications (/f)',
        defaultValue: false,
        xs: 12,
        helperText: 'Windows only: adds /f so programs are closed without asking to save their work. Ignored on Linux.',
    },
}

exports.configDialog = {
    maxWidth: 'sm',
}

exports.init = api => {
    let schedules = []
    let lastRuns = {}
    let history = []
    let rebooting = false
    let scheduleTimer = null
    let lastCheckAt = null
    let lastCheckInfo = null

    const startedAt = Date.now()
    const SCHEDULES_FILE = path.join(api.storageDir, 'schedules.json')
    const LASTRUNS_FILE = path.join(api.storageDir, 'last-runs.json')
    const HISTORY_FILE = path.join(api.storageDir, 'history.json')
    const SAFETY_FLAG_FILE = path.join(api.storageDir, SAFETY_FLAG_NAME)
    const AUDIT_FILE = path.join(api.storageDir, 'reboot.log')

    // ------------------------------------------------------------------ utils

    // File-only logging: HFS console stays quiet (api.log is intentionally unused).
    function log(...args) {
        const line = args.map(a => (a && a.stack) ? a.stack : String(a)).join(' ')
        try {
            const file = path.join(api.storageDir, 'plugin.log')
            if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES)
                fs.writeFileSync(file, '', 'utf8')
            fs.appendFileSync(file, new Date().toISOString() + ' ' + line + '\r\n', 'utf8')
        } catch { }
    }

    function audit(line) {
        try {
            fs.mkdirSync(api.storageDir, { recursive: true })
            if (fs.existsSync(AUDIT_FILE) && fs.statSync(AUDIT_FILE).size > MAX_AUDIT_BYTES)
                fs.writeFileSync(AUDIT_FILE, '', 'utf8')
            fs.appendFileSync(AUDIT_FILE, new Date().toISOString() + '  ' + line + '\r\n', 'utf8')
        } catch { }
    }

    function readJson(file, fallback) {
        try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
    }

    function writeJson(file, data) {
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true })
            fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
        } catch (err) {
            log('cannot write', file, ':', err?.message || err)
        }
    }

    function isAdminRequest(ctx) {
        if (!ctx) return false
        try {
            if (typeof api.ctxAdminAccess === 'function' && api.ctxAdminAccess(ctx)) return true
        } catch { }
        try {
            if (api.ctxBelongsTo(ctx, ['admin'])) return true
        } catch { }
        try {
            const username = api.getCurrentUsername(ctx)
            if (username && api.getAccount(username)?.admin) return true
        } catch { }
        try {
            if (ctx.state?.account?.admin) return true
        } catch { }
        return false
    }

    function assertAdmin(ctx) {
        if (!isAdminRequest(ctx)) throw Error('admin only')
    }

    function pad2(n) { return String(n).padStart(2, '0') }

    // "YYYY-MM-DDTHH:MM" in server local time
    function localStamp(date) {
        return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    }

    function shutdownExe() {
        return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'shutdown.exe')
    }

    // Locate a Linux system command in the usual sbin/bin directories.
    function findLinuxExe(name) {
        for (const dir of ['/sbin', '/usr/sbin', '/bin', '/usr/bin']) {
            const candidate = path.join(dir, name)
            try {
                if (fs.statSync(candidate).isFile()) return candidate
            } catch { }
        }
        return ''
    }

    // -------------------------------------------------------------- settings

    function currentSettings() {
        let forceApps = false
        try { forceApps = api.getConfig('forceApps') === true } catch { }
        return { forceApps }
    }

    // ------------------------------------------------------------------ plans

    function buildPlan() {
        const settings = currentSettings()
        if (process.platform === 'linux') {
            const exe = findLinuxExe('reboot')
            const args = []
            return {
                exe,
                args,
                display: exe ? formatCommand(exe, args) : 'reboot (command not found)',
                forceApps: false,
                platform: 'linux',
            }
        }
        const args = ['/r', '/t', '0', '/d', 'p:4:1']
        if (settings.forceApps) args.push('/f')
        return {
            exe: shutdownExe(),
            args,
            display: formatCommand(shutdownExe(), args),
            forceApps: settings.forceApps,
            platform: 'win32',
        }
    }

    function formatCommand(exe, args) {
        return [exe].concat(args).map(arg => {
            const s = String(arg)
            return /[\s"]/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s
        }).join(' ')
    }

    function safetyState() {
        const blocked = fs.existsSync(SAFETY_FLAG_FILE)
        return {
            blocked,
            message: blocked
                ? 'storage/BLOCK-REBOOT is present: the reboot was blocked and nothing was executed.'
                : '',
            flagPath: SAFETY_FLAG_FILE,
        }
    }

    // ----------------------------------------------------------------- history

    function readHistory() {
        const raw = readJson(HISTORY_FILE, [])
        return Array.isArray(raw) ? raw.filter(x => x && typeof x === 'object') : []
    }

    function recordHistory(data) {
        const entry = { at: new Date().toISOString(), ...data }
        history = [entry, ...readHistory()].slice(0, MAX_HISTORY)
        writeJson(HISTORY_FILE, history)
        return entry
    }

    // -------------------------------------------------------------- schedules

    function genId() {
        return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    }

    function normalizeSchedule(raw) {
        if (!raw || typeof raw !== 'object') return null
        const time = typeof raw.time === 'string' ? raw.time.trim() : ''
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null
        const days = {}
        for (const key of DAY_KEYS) days[key] = !raw.days || raw.days[key] !== false
        return {
            id: typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(raw.id) ? raw.id : genId(),
            enabled: raw.enabled !== false,
            time,
            days,
        }
    }

    function loadSchedules() {
        const raw = readJson(SCHEDULES_FILE, [])
        return Array.isArray(raw) ? raw.map(normalizeSchedule).filter(Boolean) : []
    }

    function reloadLastRuns() {
        const raw = readJson(LASTRUNS_FILE, {})
        lastRuns = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    }

    function nextRunIso(schedule, from) {
        if (!schedule.enabled) return null
        const [hours, minutes] = schedule.time.split(':').map(Number)
        for (let offset = 0; offset <= 7; offset++) {
            const candidate = new Date(from)
            candidate.setDate(candidate.getDate() + offset)
            candidate.setHours(hours, minutes, 0, 0)
            if (candidate.getTime() <= from.getTime()) continue
            if (schedule.days[DAY_KEYS[candidate.getDay()]] === false) continue
            return candidate.toISOString()
        }
        return null
    }

    function checkSchedules() {
        lastCheckAt = new Date().toISOString()
        try {
            // Re-read from disk on every tick: HFS can hot-reload the plugin, and a
            // request may be served by an instance whose memory is older than the file.
            schedules = loadSchedules()
            reloadLastRuns()
            const now = new Date()
            lastCheckInfo = {
                at: lastCheckAt,
                hhmm: `${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
                dayKey: DAY_KEYS[now.getDay()],
                schedules: schedules.length,
                uptimeSeconds: Math.round(process.uptime()),
                restarting: rebooting,
            }
            if (rebooting) return
            // never reboot the machine right after it (or HFS) started
            if (process.uptime() * 1000 < MIN_UPTIME_FOR_SCHEDULE) return
            const stamp = localStamp(now)
            const hhmm = stamp.slice(11)
            const dayKey = DAY_KEYS[now.getDay()]
            for (const schedule of schedules) {
                if (!schedule.enabled) continue
                if (schedule.days[dayKey] === false) continue
                if (schedule.time !== hhmm) continue
                if (lastRuns[schedule.id] === stamp) continue
                log('scheduled reboot due:', schedule.time, dayKey)
                performReboot('schedule ' + schedule.time).then(result => {
                    if (!result || !result.ok) return
                    lastRuns[schedule.id] = stamp
                    writeJson(LASTRUNS_FILE, lastRuns)
                }).catch(err => log('scheduled reboot failed:', err?.message || err))
                return
            }
        } catch (err) {
            log('schedule check failed:', err?.message || err)
        }
    }

    // ------------------------------------------------------------- execution

    function runCommand(exe, args, timeoutMs = 30000) {
        return new Promise(resolve => {
            let settled = false
            let stdout = ''
            let stderr = ''
            const finish = value => {
                if (settled) return
                settled = true
                resolve(value)
            }
            let child
            try {
                child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
            } catch (err) {
                return finish({ ok: false, error: err?.message || String(err), stdout, stderr })
            }
            child.stdout?.on('data', chunk => {
                stdout += String(chunk)
                if (stdout.length > 8000) stdout = stdout.slice(-8000)
            })
            child.stderr?.on('data', chunk => {
                stderr += String(chunk)
                if (stderr.length > 8000) stderr = stderr.slice(-8000)
            })
            const timer = setTimeout(() => {
                try { child.kill() } catch { }
                finish({ ok: false, timedOut: true, stdout: stdout.trim(), stderr: stderr.trim() })
            }, timeoutMs)
            child.once('error', err => {
                clearTimeout(timer)
                finish({ ok: false, error: err?.message || String(err), stdout: stdout.trim(), stderr: stderr.trim() })
            })
            child.once('exit', code => {
                clearTimeout(timer)
                finish({ ok: code === 0, code, stdout: stdout.trim(), stderr: stderr.trim() })
            })
        })
    }

    // Issue an immediate reboot; storage/BLOCK-REBOOT is the only exception.
    async function performReboot(reason) {
        if (process.platform !== 'win32' && process.platform !== 'linux')
            throw Error('Reboot-Computer supports Windows and Linux only')
        if (rebooting)
            return { ok: true, already: true, pid: process.pid }
        rebooting = true
        try {
            const plan = buildPlan()
            const safety = safetyState()

            if (safety.blocked) {
                const entry = recordHistory({
                    mode: 'blocked',
                    reason,
                    command: plan.display,
                    result: 'blocked by BLOCK-REBOOT',
                })
                audit(`BLOCKED  reason=${reason}  ${plan.display}`)
                log('reboot blocked by storage/BLOCK-REBOOT:', reason)
                return {
                    ok: true,
                    blocked: true,
                    reason,
                    plan,
                    safety,
                    entry,
                    message: safety.message,
                }
            }

            if (!plan.exe)
                throw Error('reboot command not found in /sbin, /usr/sbin, /bin or /usr/bin')
            const result = await runCommand(plan.exe, plan.args, 30000)
            if (!result.ok) {
                audit(`FAIL  reason=${reason}  ${plan.display}  code=${result.code ?? ''} ${result.error || ''} ${result.stderr || ''}`)
                throw Error(result.error
                    || `${path.basename(plan.exe)} failed with code ${result.code}${result.stderr ? ': ' + result.stderr : ''}`)
            }

            const entry = recordHistory({
                mode: 'real',
                reason,
                command: plan.display,
                result: 'issued',
            })
            audit(`REAL  reason=${reason}  ${plan.display}`)
            log('reboot issued:', reason, plan.display)
            return {
                ok: true,
                blocked: false,
                reason,
                plan,
                safety,
                entry,
                output: result.stdout,
                message: 'Reboot command sent. The computer is restarting now.',
            }
        } finally {
            rebooting = false
        }
    }

    // ---------------------------------------------------------------- status

    function snapshot() {
        const now = new Date()
        return {
            ok: true,
            version: exports.version,
            settings: currentSettings(),
            safety: safetyState(),
            schedules: schedules.map(schedule => ({
                ...schedule,
                nextRun: nextRunIso(schedule, now),
                lastRun: lastRuns[schedule.id] || null,
            })),
            machine: {
                hostname: os.hostname(),
                platform: process.platform,
                release: os.release(),
                arch: os.arch(),
                uptimeSeconds: Math.round(os.uptime()),
            },
            process: {
                pid: process.pid,
                uptimeSeconds: Math.round(process.uptime()),
            },
            history: readHistory().slice(0, 8),
            now: now.toISOString(),
            serverTime: `${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
            debug: {
                pluginUptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
                timerActive: Boolean(scheduleTimer),
                lastCheckAt,
                lastCheckInfo,
                minUptimeMs: MIN_UPTIME_FOR_SCHEDULE,
                confirmWordRequired: CONFIRM_WORD,
            },
        }
    }

    // -------------------------------------------------------------------- api

    function getState(params, ctx) {
        assertAdmin(ctx)
        return snapshot()
    }

    function saveSchedules(params, ctx) {
        assertAdmin(ctx)
        const list = Array.isArray(params?.schedules) ? params.schedules : []
        const normalized = []
        const seen = new Set()
        for (const raw of list.slice(0, 100)) {
            const schedule = normalizeSchedule(raw)
            if (!schedule) continue
            if (seen.has(schedule.id)) schedule.id = genId()
            seen.add(schedule.id)
            normalized.push(schedule)
        }
        schedules = normalized
        writeJson(SCHEDULES_FILE, schedules)
        log('schedules saved:', schedules.length)
        api.setTimeout(checkSchedules, 1500)
        return { ...snapshot(), saved: true }
    }

    // Show the exact command that a reboot request would run. Never executes.
    function preview(params, ctx) {
        assertAdmin(ctx)
        const plan = buildPlan()
        const safety = safetyState()
        return {
            ok: true,
            blocked: safety.blocked,
            safety,
            plan,
            willExecute: (process.platform === 'win32' || process.platform === 'linux') && !safety.blocked,
            notes: [
                'This endpoint never executes anything; it only builds the command line.',
                safety.blocked
                    ? 'storage/BLOCK-REBOOT is present: a reboot request would be blocked.'
                    : 'A reboot request would really run the command above.',
            ],
            state: snapshot(),
        }
    }

    async function rebootNow(params, ctx) {
        assertAdmin(ctx)
        if (String(params?.confirm || '').trim().toUpperCase() !== CONFIRM_WORD)
            throw Error(`confirmation required: send confirm="${CONFIRM_WORD}"`)
        const reason = params?.reason ? String(params.reason).slice(0, 120) : ('manual from ' + (ctx.ip || 'unknown'))
        const result = await performReboot(reason)
        return { ...result, state: snapshot() }
    }

    function getAudit(params, ctx) {
        assertAdmin(ctx)
        let text = ''
        try {
            const stat = fs.statSync(AUDIT_FILE)
            const fd = fs.openSync(AUDIT_FILE, 'r')
            try {
                const start = Math.max(0, stat.size - 32 * 1024)
                const buf = Buffer.alloc(stat.size - start)
                fs.readSync(fd, buf, 0, buf.length, start)
                text = buf.toString('utf8')
            } finally { fs.closeSync(fd) }
        } catch { }
        return { ok: true, text, path: AUDIT_FILE }
    }

    // ------------------------------------------------------------- frontend

    function middleware(ctx) {
        if (ctx.method !== 'GET') return

        // assets of this plugin, served with no-cache so an update is picked up immediately
        const asset = /^\/~\/plugins\/Reboot-Computer\/(admin\.js|ping\.txt)$/.exec(ctx.path)
        if (asset) {
            return () => {
                const file = path.join(PUBLIC_DIR, asset[1])
                ctx.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
                ctx.set('Pragma', 'no-cache')
                ctx.type = asset[1].endsWith('.js')
                    ? 'application/javascript; charset=utf-8'
                    : 'text/plain; charset=utf-8'
                ctx.body = fs.existsSync(file) ? fs.readFileSync(file) : ''
            }
        }

        // inject the admin script into the admin panel page
        if (ctx.path !== '/~/admin' && ctx.path !== '/~/admin/') return
        return () => {
            if (typeof ctx.body !== 'string') return
            if (ctx.body.includes('hfs-reboot-computer-admin')) return
            const prefix = ctx.state?.revProxyPath || ''
            const base = prefix + '/~/plugins/' + PLUGIN_ID + '/'
            const tag = `<script id="hfs-reboot-computer-admin" src="${base}admin.js?v=${exports.version}"></script>`
            if (ctx.body.includes('</head>')) ctx.body = ctx.body.replace('</head>', tag + '</head>')
            else if (ctx.body.includes('</body>')) ctx.body = ctx.body.replace('</body>', tag + '</body>')
        }
    }

    // --------------------------------------------------------------- startup

    schedules = loadSchedules()
    reloadLastRuns()
    history = readHistory()

    scheduleTimer = api.setInterval(checkSchedules, SCHEDULE_TICK_MS)
    api.setTimeout(checkSchedules, 5000)
    log('started; schedules =', schedules.length, '; blocked =', safetyState().blocked)

    return {
        middleware,
        customRest: {
            rebootComputer_state: getState,
            rebootComputer_saveSchedules: saveSchedules,
            rebootComputer_preview: preview,
            rebootComputer_reboot: rebootNow,
            rebootComputer_audit: getAudit,
        },
        unload() {
            if (scheduleTimer) {
                try { api.clearInterval(scheduleTimer) } catch { }
                try { clearInterval(scheduleTimer) } catch { }
                scheduleTimer = null
            }
        },
    }
}
