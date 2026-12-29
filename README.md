# Reboot-Computer (HFS plugin)

Reboots the **whole computer** (Windows or Linux) from the HFS admin panel, next to
**Restart-Server** (which only restarts `hfs.exe`). Same simple shape as
Restart-Server: one button plus its own daily schedule list.

On the admin logout page (`/~/admin/#/logout`) it adds:

1. a **Reboot Computer** button directly below the Restart-Server button (or
   below *Quit HFS* when Restart-Server is not installed);
2. a compact **Reboot schedules** panel, defined and stored by this plugin.

```
C:\0THER\HFS3\plugins\Reboot-Computer\
    plugin.js
    public\admin.js
    public\ping.txt
    storage\            (created at runtime: schedules, history, logs)
```

## What a click does

**One click asks for confirmation, then reboots immediately.** There is no
typed word, no countdown and no shutdown comment/notice. The OK button sends:

Windows:

```
shutdown.exe /r /t 0 /d p:4:1 [/f]
```

Linux:

```
/sbin/reboot
```

The Linux command is looked up in `/sbin`, `/usr/sbin`, `/bin`, `/usr/bin`.
The Windows-only `/f` option does not apply on Linux.

The page loses its connection while the machine goes down; after the reboot
start HFS again (or keep it in the Windows startup list).

## Settings (plugin options)

Only the optional `/f` is configurable, under
**Plugins → Reboot-Computer → Options**:

| Setting | Default | Meaning |
| --- | --- | --- |
| Force close applications (/f) | off | Windows only: close programs without "save your work" prompts |

## Scheduled reboots

The **Reboot schedules** panel keeps a list of daily times, each with its own
weekday selection (server local time). These schedules belong to this plugin
and are stored in `storage/schedules.json`; Restart-Server is not involved.

* at most one reboot per day and time;
* no scheduled reboot in the first 3 minutes after a (re)start;
* uses the current plugin settings (`/f`).

## Emergency hard block

If the file `storage/BLOCK-REBOOT` exists, every reboot request is **refused
and nothing is executed** (the panel says `BLOCKED`). This is not a normal
setting; it is an emergency switch. Delete the file to allow reboots again.

## API (admin only)

All endpoints are `POST /~/api/...` with `x-hfs-anti-csrf: 1`.

| Endpoint | Purpose |
| --- | --- |
| `_rebootComputer_state` | settings, schedules, machine, history |
| `_rebootComputer_saveSchedules` | `{ schedules: [{ id, enabled, time, days }] }` |
| `_rebootComputer_preview` | shows the exact command, never executes |
| `_rebootComputer_reboot` | `{ confirm: "REBOOT", reason }`; reboots immediately unless `BLOCK-REBOOT` exists |
| `_rebootComputer_audit` | tail of `storage/reboot.log` |

The UI sends `confirm: "REBOOT"` automatically; the field only guards direct
API calls.

## Files written at runtime

| File | Content |
| --- | --- |
| `storage/schedules.json` | daily reboot list (this plugin only) |
| `storage/last-runs.json` | last run per schedule |
| `storage/history.json` | last 40 attempts |
| `storage/reboot.log` | audit trail (REAL / BLOCKED / FAIL) |
| `storage/plugin.log` | plugin log |
| `storage/BLOCK-REBOOT` | optional emergency block |

## Coexistence with Restart-Server

* plugin id `Reboot-Computer` vs `Restart-Server`;
* own storage folder and files;
* own DOM ids `hfs-reboot-computer-btn` / `hfs-reboot-computer-panel`;
* own script tag `hfs-reboot-computer-admin`;
* own API prefix `_rebootComputer_*`;
* the button is inserted *after* the Restart-Server button, and both scripts
  keep their own `window.__...Loaded` guard, so load order does not matter.

## Requirements

* Windows and Linux.
* Any account with the standard Windows *shut down the system* right; HFS runs
  as Administrator here. On Linux the server process needs root (or the
  appropriate permission) to run `reboot`.

## 中文摘要

在後端 `/~/admin/#/logout` 頁面，「Quit HFS」與「Restart Server」下方會多出
「Reboot Computer」按鈕，下面是本外掛自己的「Reboot schedules」排程清單
（可設定每日時間與星期、新增／刪除、暫停）。

按一下會先跳出「確定／取消」對話框，確定後**立即重啓**（Windows）：

```
shutdown.exe /r /t 0 /d p:4:1 [/f]
```

Linux 則執行 `/sbin/reboot`。Windows 的 `/f` 設定不適用於 Linux。

沒有輸入確認字、沒有倒數、沒有關機提示。只有 `/f`（強制關閉程式）可在
**Plugins → Reboot-Computer → Options** 設定。

若建立 `storage/BLOCK-REBOOT` 檔案，所有重啓請求會被拒絕且不執行，刪除該檔
即可恢復。
