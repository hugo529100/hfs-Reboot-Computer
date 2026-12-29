/* Reboot-Computer — admin panel extension
 *
 * Injected into /~/admin/ by plugin.js (middleware).
 *
 * On the logout page (#/logout) it adds:
 *   1. a "Reboot Computer" button right below the Restart-Server button
 *      (or below "Quit HFS" when Restart-Server is not installed);
 *   2. a compact "Reboot schedules" panel, defined and stored by this plugin.
 *
 * One click asks for confirmation (OK / Cancel) and then reboots immediately
 * (shutdown.exe /r /t 0): no typed word, no countdown and no shutdown notice.
 * /f is a plugin setting (Plugins -> Reboot-Computer -> Options).
 */
(function () {
    'use strict'

    if (window.__hfsRebootComputerLoaded) return
    window.__hfsRebootComputerLoaded = true

    if (!/\/~\/admin(?:\/|$)/.test(location.pathname)) return

    var PLUGIN_ID = 'Reboot-Computer'
    var BTN_ID = 'hfs-reboot-computer-btn'
    var PANEL_ID = 'hfs-reboot-computer-panel'
    var RESTART_BTN_ID = 'hfs-restart-server-btn'
    var SHUTDOWN_BTN_ID = 'hfs-shutdown-server-btn'
    var LABEL = 'Reboot Computer'
    var LABEL_BUSY = 'Rebooting…'
    var CONFIRM_WORD = 'REBOOT'
    var DANGER = '#c62828'
    var POWER_ICON = 'M13 3h-2v10h2V3zm4.83 2.17-1.42 1.42A6.92 6.92 0 0 1 19 12a7 7 0 0 1-14 0c0-2.02.86-3.84 2.24-5.12L5.83 5.17A8.93 8.93 0 0 0 3 12a9 9 0 0 0 18 0c0-2.74-1.23-5.18-3.17-6.83z'
    var DAY_DEFS = [
        ['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'],
        ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun'],
    ]

    var prefixPath = (function () {
        var i = location.pathname.indexOf('/~/admin')
        return i >= 0 ? location.pathname.slice(0, i) : ''
    })()
    var API_BASE = location.origin + prefixPath + '/~/api/'

    var st = {
        loaded: false,
        busy: false,
        saving: false,
        schedules: [],
        machine: null,
        safety: null,
        serverTime: null,
        status: null,
        error: null,
    }

    var ensureTimer = null
    var saveTimer = null
    var schedulesRev = 0
    var savedSchedulesRev = 0
    var refreshing = null

    // ------------------------------------------------------------------ utils

    function onLogoutPage() {
        var hash = location.hash || ''
        return hash === '#/logout' || hash.indexOf('#/logout') === 0
    }

    function normalizeText(text) {
        return String(text || '').replace(/\s+/g, ' ').trim()
    }

    async function apiCall(name, body) {
        var res = await fetch(API_BASE + name, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-hfs-anti-csrf': '1' },
            credentials: 'same-origin',
            body: JSON.stringify(body || {}),
        })
        var data = null
        try { data = await res.json() } catch (e) { }
        if (!res.ok) throw new Error((data && (data.message || data.error)) || ('HTTP ' + res.status))
        return data
    }

    // ---------------------------------------------------------------- theme

    function findQuitButton() {
        var buttons = document.querySelectorAll('button')
        for (var i = 0; i < buttons.length; i++) {
            var text = normalizeText(buttons[i].textContent)
            if (/^quit hfs$/i.test(text)) return buttons[i]
            if (/^(結束|退出|停止|終止|關閉)\s*HFS$/i.test(text)) return buttons[i]
        }
        return null
    }

    function findPrimaryButton() {
        var buttons = document.querySelectorAll('button.MuiButton-contained.MuiButton-colorPrimary')
        for (var i = 0; i < buttons.length; i++) {
            if (buttons[i].id === BTN_ID) continue
            if (normalizeText(buttons[i].textContent) !== '') return buttons[i]
        }
        return null
    }

    function parseColor(value) {
        var m = /^rgba?\(([^)]+)\)$/.exec(value || '')
        if (!m) return null
        var p = m[1].split(',').map(Number)
        return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }
    }

    function colorfulness(c) {
        return c ? Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b) : -1
    }

    function theme() {
        var accent = '#ff9900'
        try {
            var source = findPrimaryButton() || findQuitButton()
            if (source) {
                var cs = getComputedStyle(source)
                var fg = parseColor(cs.color)
                var bg = parseColor(cs.backgroundColor)
                var pick = fg
                if (bg && bg.a > 0.2 && colorfulness(bg) >= colorfulness(fg)) pick = bg
                if (pick) accent = 'rgb(' + pick.r + ',' + pick.g + ',' + pick.b + ')'
            }
        } catch (e) { }
        function fade(alpha) {
            var c = parseColor(accent)
            if (!c) return accent
            return 'rgba(' + c.r + ',' + c.g + ',' + c.b + ',' + alpha + ')'
        }
        var rgb = parseColor(accent)
        var lum = rgb ? (0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b) / 255 : 0
        return {
            accent: accent,
            ink: lum > 0.55 ? '#111' : '#fff',
            faint: fade(0.45),
            ghost: fade(0.18),
            bg: fade(0.05),
        }
    }

    function el(tag, style, text) {
        var node = document.createElement(tag)
        if (style) node.style.cssText = style
        if (text != null) node.textContent = text
        return node
    }

    function button(style, label, onClick, disabled) {
        var node = el('button', style, label)
        node.type = 'button'
        if (disabled) {
            node.disabled = true
            node.style.opacity = '0.45'
            node.style.cursor = 'default'
        }
        if (onClick) node.addEventListener('click', function (ev) { ev.preventDefault(); onClick(ev) })
        return node
    }

    // ---------------------------------------------------------------- button

    function findAnchor() {
        // Keep Reboot Computer after Shutdown Server when that new button exists
        // (insertion order can vary because plugins load in any order).
        var shutdown = document.getElementById(SHUTDOWN_BTN_ID)
        if (shutdown && shutdown.parentNode) return shutdown
        var restart = document.getElementById(RESTART_BTN_ID)
        if (restart && restart.parentNode) return restart
        return findQuitButton()
    }

    function buildButton() {
        var template = document.getElementById(RESTART_BTN_ID) || findPrimaryButton()
        var btn = template ? template.cloneNode(true) : document.createElement('button')
        btn.id = BTN_ID
        btn.type = 'button'
        btn.disabled = false
        if (btn.removeAttribute) btn.removeAttribute('aria-label')
        btn.setAttribute('aria-label', 'Reboot the computer')
        btn.title = 'Reboot the whole computer (Windows shutdown.exe or Linux reboot)'
        btn.style.background = DANGER
        btn.style.color = '#fff'
        btn.style.opacity = '1'

        var icon = btn.querySelector('span.MuiButton-icon')
        if (icon) {
            var svg = icon.querySelector('svg')
            if (svg) {
                while (svg.firstChild) svg.removeChild(svg.firstChild)
                var path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
                path.setAttribute('d', POWER_ICON)
                svg.appendChild(path)
            }
        }
        while (btn.firstChild) btn.removeChild(btn.firstChild)
        if (icon) btn.appendChild(icon)
        btn.appendChild(el('span', '', LABEL))
        btn.addEventListener('click', onClickReboot, true)
        return btn
    }

    function syncButton() {
        var btn = document.getElementById(BTN_ID)
        if (!btn) return
        btn.disabled = !!st.busy
        var label = btn.querySelector('span:last-child')
        if (label) label.textContent = st.busy ? LABEL_BUSY : LABEL
    }

    function ensureButton() {
        if (!onLogoutPage()) { removeButton(); return }
        if (document.getElementById(BTN_ID)) { syncButton(); return }
        var anchor = findAnchor()
        if (!anchor || !anchor.parentNode) return
        anchor.parentNode.insertBefore(buildButton(), anchor.nextSibling)
        syncButton()
    }

    function removeButton() {
        var btn = document.getElementById(BTN_ID)
        if (btn && btn.parentNode) btn.parentNode.removeChild(btn)
    }

    // --------------------------------------------------------------- actions

    function onClickReboot(ev) {
        ev.preventDefault()
        ev.stopPropagation()
        if (st.busy) return
        var host = st.machine && st.machine.hostname ? st.machine.hostname : 'this computer'
        var blocked = Boolean(st.safety && st.safety.blocked)
        var lines = [
            'Reboot ' + host + ' now?',
            '',
            '• HFS and every other program will close',
            '• The computer restarts immediately',
        ]
        if (blocked) lines.push('', 'storage/BLOCK-REBOOT is present: the request will be blocked.')
        lines.push('', 'OK = reboot, Cancel = abort')
        if (window.confirm(lines.join('\n'))) doReboot()
    }

    async function doReboot() {
        if (st.busy) return
        st.busy = true
        st.error = null
        st.status = null
        syncButton()
        renderPanel()
        try {
            var res = await apiCall('_rebootComputer_reboot', { confirm: CONFIRM_WORD, reason: 'admin panel' })
            if (res.state) applyState(res.state)
            st.status = {
                kind: res.blocked ? 'blocked' : 'info',
                text: res.message || (res.blocked ? 'Reboot blocked.' : 'Reboot command sent.'),
            }
        } catch (err) {
            var message = err && err.message ? err.message : String(err)
            // The connection dies when the machine goes down; that is the success case.
            if (/fetch|network|load failed|aborted/i.test(message))
                st.status = { kind: 'info', text: 'Reboot command sent. The server is going down.' }
            else
                st.error = 'Reboot failed: ' + message
        } finally {
            st.busy = false
            syncButton()
            renderPanel()
        }
    }

    // ---------------------------------------------------------------- state

    function applyState(data) {
        if (!data || typeof data !== 'object') return
        if (Array.isArray(data.schedules) && schedulesRev === savedSchedulesRev) st.schedules = data.schedules
        st.safety = data.safety || st.safety
        st.machine = data.machine || st.machine
        if (data.serverTime) st.serverTime = data.serverTime
        st.loaded = true
    }

    function panelStateKey() {
        return JSON.stringify({
            loaded: st.loaded,
            schedules: st.schedules,
            safety: st.safety && st.safety.blocked,
            machine: st.machine && st.machine.hostname,
            serverTime: st.serverTime,
            status: st.status,
            error: st.error,
        })
    }

    function refresh() {
        if (st.busy || st.saving) return Promise.resolve()
        if (refreshing) return refreshing
        refreshing = (async function () {
            var before = panelStateKey()
            try {
                applyState(await apiCall('_rebootComputer_state', {}))
                st.error = null
            } catch (err) {
                st.error = 'Cannot query the plugin: ' + (err && err.message ? err.message : err)
            } finally {
                refreshing = null
                if (panelStateKey() !== before) {
                    syncButton()
                    renderPanel({ preserveFocus: true })
                }
            }
        })()
        return refreshing
    }

    // ------------------------------------------------------------- schedules

    function scheduleSave() {
        schedulesRev++
        clearTimeout(saveTimer)
        saveTimer = setTimeout(saveSchedulesNow, 400)
    }

    async function saveSchedulesNow() {
        if (st.saving) return
        st.saving = true
        st.error = null
        var sentRev = schedulesRev
        var payload = st.schedules.map(function (s) {
            return { id: s.id, enabled: s.enabled, time: s.time, days: s.days }
        })
        try {
            var data = await apiCall('_rebootComputer_saveSchedules', { schedules: payload })
            savedSchedulesRev = sentRev
            applyState(data)
        } catch (err) {
            st.error = 'Save failed: ' + (err && err.message ? err.message : err)
        } finally {
            st.saving = false
            renderPanel({ preserveFocus: true })
            if (sentRev !== schedulesRev) {
                clearTimeout(saveTimer)
                saveTimer = setTimeout(saveSchedulesNow, 400)
            }
        }
    }

    function formatNext(iso) {
        if (!iso) return ''
        var date = new Date(iso)
        var now = new Date()
        var time = date.toTimeString().slice(0, 5)
        if (date.toDateString() === now.toDateString()) return 'today ' + time
        var tomorrow = new Date(now)
        tomorrow.setDate(tomorrow.getDate() + 1)
        if (date.toDateString() === tomorrow.toDateString()) return 'tomorrow ' + time
        return date.toLocaleDateString(undefined, { weekday: 'short' }) + ' ' + time
    }

    // ---------------------------------------------------------------- panel

    var inputStyle = function (c) {
        return 'background:transparent;color:' + c.accent + ';border:1px solid ' + c.faint +
            ';border-radius:4px;padding:2px 6px;font:inherit;font-size:13px;color-scheme:dark;'
    }

    function captureFocus(panel) {
        var active = document.activeElement
        if (!active || !panel.contains(active) || !active.id) return null
        var info = { id: active.id, start: null, end: null }
        try {
            info.start = active.selectionStart
            info.end = active.selectionEnd
        } catch (e) { }
        return info
    }

    function restoreFocus(panel, info) {
        var node = document.getElementById(info.id)
        if (!node || !panel.contains(node)) return
        try {
            node.focus()
            if (info.start != null && node.setSelectionRange) node.setSelectionRange(info.start, info.end)
        } catch (e) { }
    }

    function renderRow(schedule, c) {
        var row = el('div', 'display:flex;flex-wrap:wrap;align-items:center;gap:7px;padding:6px 0;border-top:1px solid ' + c.ghost + ';')

        var enableLabel = el('label', 'display:flex;align-items:center;gap:4px;font-size:11.5px;opacity:.85;cursor:pointer;')
        var enable = document.createElement('input')
        enable.type = 'checkbox'
        enable.checked = schedule.enabled !== false
        enable.style.accentColor = c.accent
        enable.addEventListener('change', function () {
            schedule.enabled = enable.checked
            scheduleSave()
        })
        enableLabel.appendChild(enable)
        enableLabel.appendChild(document.createTextNode('On'))
        row.appendChild(enableLabel)

        var timeInput = document.createElement('input')
        timeInput.type = 'time'
        timeInput.value = schedule.time
        timeInput.style.cssText = inputStyle(c) + 'width:92px;'
        timeInput.addEventListener('change', function () {
            if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(timeInput.value)) {
                timeInput.value = schedule.time
                return
            }
            schedule.time = timeInput.value
            scheduleSave()
        })
        row.appendChild(timeInput)

        var days = el('div', 'display:flex;gap:3px;')
        DAY_DEFS.forEach(function (def) {
            var key = def[0]
            var on = schedule.days && schedule.days[key] !== false
            var dayBtn = el('button', 'font:inherit;font-size:10.5px;line-height:1;padding:4px 5px;border-radius:4px;cursor:pointer;' +
                'border:1px solid ' + (on ? c.accent : c.ghost) + ';background:' + (on ? c.accent : 'transparent') +
                ';color:' + (on ? c.ink : c.accent) + ';', def[1])
            dayBtn.type = 'button'
            dayBtn.title = 'Reboot on ' + def[1]
            dayBtn.addEventListener('click', function (ev) {
                ev.preventDefault()
                schedule.days = schedule.days || {}
                schedule.days[key] = schedule.days[key] === false
                scheduleSave()
                renderPanel({ preserveFocus: true })
            })
            days.appendChild(dayBtn)
        })
        row.appendChild(days)

        var nextText = schedule.enabled === false ? 'paused'
            : (schedule.nextRun ? 'next: ' + formatNext(schedule.nextRun) : '')
        row.appendChild(el('span', 'font-size:10.5px;opacity:.6;margin-left:auto;', nextText))

        var del = button('font:inherit;font-size:12px;line-height:1;padding:3px 7px;border-radius:4px;cursor:pointer;' +
            'border:1px solid ' + c.ghost + ';background:transparent;color:' + c.accent + ';', '✕', function () {
                if (!window.confirm('Delete the ' + schedule.time + ' reboot schedule?')) return
                var i = st.schedules.indexOf(schedule)
                if (i >= 0) st.schedules.splice(i, 1)
                scheduleSave()
                renderPanel()
            })
        del.title = 'Delete this schedule'
        row.appendChild(del)
        return row
    }

    function renderPanel(opts) {
        var panel = document.getElementById(PANEL_ID)
        if (!panel) return
        var c = theme()
        panel.style.cssText = 'width:100%;max-width:640px;box-sizing:border-box;border:1px solid ' + c.ghost +
            ';border-radius:6px;padding:10px 12px;background:' + c.bg + ';margin-top:4px;'

        var focus = opts && opts.preserveFocus ? captureFocus(panel) : null
        panel.innerHTML = ''

        if (!st.loaded) {
            panel.appendChild(el('div', 'font-size:12px;opacity:.7;padding:4px 0;', st.error || 'Loading…'))
            return
        }

        var header = el('div', 'display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;')
        header.appendChild(el('div', 'font-size:15px;font-weight:600;', 'Reboot schedules'))
        header.appendChild(el('div', 'font-size:11px;opacity:.6;margin-left:auto;',
            st.serverTime ? 'server time ' + st.serverTime : ''))
        panel.appendChild(header)

        panel.appendChild(el('div', 'font-size:12px;opacity:.72;line-height:1.45;margin:4px 0 6px;',
            'The computer reboots itself once per day at each enabled time (server local time). ' +
            'These schedules are defined and stored by this plugin.'))

        var list = el('div', '')
        if (!st.schedules.length) {
            list.appendChild(el('div', 'font-size:12px;opacity:.6;padding:6px 0;', 'No scheduled reboots yet.'))
        } else {
            st.schedules.forEach(function (schedule) {
                list.appendChild(renderRow(schedule, c))
            })
        }
        panel.appendChild(list)

        panel.appendChild(button('margin-top:7px;font:inherit;font-size:12.5px;padding:5px 11px;border-radius:4px;' +
            'cursor:pointer;border:1px solid ' + c.faint + ';background:transparent;color:' + c.accent + ';',
            '+ Add daily reboot', function () {
                st.schedules.push({
                    id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
                    enabled: true,
                    time: '03:00',
                    days: { mon: true, tue: true, wed: true, thu: true, fri: true, sat: true, sun: true },
                })
                scheduleSave()
                renderPanel()
            }))

        if (st.status) {
            var color = st.status.kind === 'blocked' ? '#f59e0b' : c.accent
            panel.appendChild(el('div', 'font-size:12px;margin-top:6px;color:' + color + ';', st.status.text))
        }
        if (st.error) {
            panel.appendChild(el('div', 'font-size:12px;margin-top:6px;color:#ff6b6b;', st.error))
        } else if (st.saving) {
            panel.appendChild(el('div', 'font-size:11px;opacity:.6;margin-top:6px;', 'Saving…'))
        }

        panel.appendChild(el('div', 'font-size:10.5px;opacity:.45;margin-top:7px;line-height:1.4;',
            'Force close (/f, Windows only): Plugins › Reboot-Computer › Options.'))

        if (focus) restoreFocus(panel, focus)
    }

    function ensurePanel() {
        if (!onLogoutPage()) { removePanel(); return }
        if (document.getElementById(PANEL_ID)) return
        var anchor = document.getElementById(BTN_ID) || findAnchor()
        if (!anchor || !anchor.parentNode) return
        var panel = document.createElement('div')
        panel.id = PANEL_ID
        anchor.parentNode.insertBefore(panel, anchor.nextSibling)
        renderPanel()
        if (!st.loaded) refresh()
    }

    function removePanel() {
        var panel = document.getElementById(PANEL_ID)
        if (panel && panel.parentNode) panel.parentNode.removeChild(panel)
    }

    function ensureAll() {
        ensureButton()
        ensurePanel()
    }

    function scheduleEnsure() {
        if (ensureTimer) return
        ensureTimer = setTimeout(function () {
            ensureTimer = null
            ensureAll()
        }, 120)
    }

    // ----------------------------------------------------------------- start

    function start() {
        ensureAll()
        var root = document.getElementById('root') || document.body
        if (root && typeof MutationObserver !== 'undefined')
            new MutationObserver(scheduleEnsure).observe(root, { childList: true, subtree: true })
        window.addEventListener('hashchange', scheduleEnsure)
        window.addEventListener('popstate', scheduleEnsure)

        // safety net: React re-renders can remove foreign nodes without a useful mutation
        setInterval(function () { if (!st.busy) ensureAll() }, 2000)
        // periodic refresh of schedules while the panel is visible
        setInterval(function () {
            if (document.hidden || st.busy || st.saving) return
            if (!onLogoutPage()) return
            if (!document.getElementById(PANEL_ID)) return
            refresh()
        }, 10000)
        refresh()
        scheduleEnsure()
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
    else start()
})()
