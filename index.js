import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_DIR = path.dirname(fileURLToPath(import.meta.url))
const WATCHDOG_SCRIPT = path.join(PKG_DIR, 'lib', 'watchdog.cjs')
const STAGE_SCRIPT = path.join(PKG_DIR, 'lib', 'stage.cjs')
const FOCUS_SCRIPT = path.join(PKG_DIR, 'lib', 'focus.ps1')
const CAPTURE_SCRIPT = path.join(PKG_DIR, 'lib', 'capture-window.ps1')

const NS = 'dsh-restart-center'
export const ROUTES = Object.freeze({
  status: `/${NS}/status`,
  request: `/${NS}/request`,
  ack: `/${NS}/ack`,
})

const LAUNCH_ENV = 'DSH_RESTART_CENTER_LAUNCH_ID'
const DEFAULT_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DEFAULT_DATA_DIR = path.join(DEFAULT_HOME, 'restart-center', 'plugin-v1')
const BOOT_WINDOW_MS = 5 * 60 * 1000
const NOTICE_TTL_MS = 10 * 60 * 1000
const STALE_REQUEST_MS = 150 * 1000
const MAX_BODY_BYTES = 64 * 1024

export const inject = ['webServer']

export function idleState() {
  return { version: 1, id: null, status: 'idle' }
}

export function viewState(state) {
  const value = state && typeof state === 'object' ? state : idleState()
  return {
    id: typeof value.id === 'string' ? value.id : null,
    status: typeof value.status === 'string' ? value.status : 'idle',
    requestedAt: value.requestedAt ?? null,
    bootedAt: value.bootedAt ?? null,
    failedAt: value.failedAt ?? null,
    notifiedAt: value.notifiedAt ?? null,
    failureNotifiedAt: value.failureNotifiedAt ?? null,
    error: typeof value.error === 'string' ? value.error : null,
    oldHostPid: Number.isSafeInteger(value.oldHostPid) ? value.oldHostPid : null,
  }
}

function nowIso() {
  return new Date().toISOString()
}

function errorText(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function httpError(statusCode, code, message) {
  const error = new Error(message)
  error.statusCode = statusCode
  error.code = code
  return error
}

function isDesktopHost() {
  return process.platform === 'win32' && Boolean(process.versions.electron)
}

function takeLaunchRecordId() {
  const value = process.env[LAUNCH_ENV] || null
  try {
    delete process.env[LAUNCH_ENV]
  } catch {
    // The environment block is read-only in some embedding hosts; ignoring it
    // only leaves a harmless marker behind.
  }
  return value
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export function verifyDesktopProcessIdentity(pid, processName, commandLine) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { ok: false, reason: '无效的桌面应用进程号' }
  }
  if (process.platform !== 'win32') {
    return { ok: false, reason: '仅支持 Windows 桌面版 DeepSeek Harness' }
  }
  const expectedName = path.basename(process.execPath).toLowerCase()
  if (String(processName || '').toLowerCase() !== expectedName) {
    return { ok: false, reason: '当前进程不是 DeepSeek Harness 桌面应用' }
  }
  if (commandLine && !String(commandLine).toLowerCase().includes('deepseek harness')) {
    return { ok: false, reason: '当前进程不是 DeepSeek Harness 桌面应用' }
  }
  return { ok: true, appPid: pid, appExe: process.execPath }
}

export function validateDesktopAppMain(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { ok: false, reason: '无效的桌面应用进程号' }
  }
  if (process.platform !== 'win32') {
    return { ok: false, reason: '仅支持 Windows 桌面版 DeepSeek Harness' }
  }

  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction SilentlyContinue`,
    "if ($null -eq $p) { Write-Output 'MISSING'; exit 0 }",
    "Write-Output ('PROCESS=' + $p.Name + '|COMMAND=' + [string]$p.CommandLine)",
  ].join('; ')

  try {
    const output = execFileSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 12_000 },
    ).trim()
    if (output === 'MISSING') return { ok: false, reason: '找不到当前桌面应用进程' }

    const line = output.split(/\r?\n/).find((item) => item.startsWith('PROCESS=')) || ''
    const marker = '|COMMAND='
    const markerAt = line.indexOf(marker)
    if (!line.startsWith('PROCESS=') || markerAt < 0) {
      return { ok: false, reason: '无法读取桌面应用进程信息' }
    }
    const processName = line.slice('PROCESS='.length, markerAt)
    const commandLine = line.slice(markerAt + marker.length)
    return verifyDesktopProcessIdentity(pid, processName, commandLine)
  } catch (error) {
    return { ok: false, reason: `无法确认桌面应用进程：${errorText(error)}` }
  }
}

function windowsPowerShell() {
  if (process.platform !== 'win32') return 'powershell.exe'
  const root = process.env.SystemRoot || 'C:\\Windows'
  const candidate = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return fs.existsSync(candidate) ? candidate : 'powershell.exe'
}

export async function captureWindowPlacement(appPid, options = {}) {
  if (process.platform !== 'win32') return { ok: false, reason: 'not-windows' }
  const scriptPath = options.scriptPath || CAPTURE_SCRIPT
  const exe = options.powershellPath || windowsPowerShell()
  const args = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-AppPid',
    String(appPid),
  ]
  return await new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    try {
      const child = execFile(
        exe,
        args,
        { encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 256 * 1024 },
        (error, stdout) => {
          if (error) {
            done({ ok: false, reason: errorText(error) })
            return
          }
          const lines = String(stdout).trim().split(/\r?\n/).filter(Boolean)
          try {
            const parsed = JSON.parse(lines[lines.length - 1] || '')
            done(parsed && typeof parsed === 'object' ? parsed : { ok: false, reason: 'capture output was not an object' })
          } catch {
            done({ ok: false, reason: 'capture output was not JSON' })
          }
        },
      )
      child.once('error', (error) => done({ ok: false, reason: errorText(error) }))
    } catch (error) {
      done({ ok: false, reason: errorText(error) })
    }
  })
}

export function normalizeWindowPlacement(value) {
  if (!value || typeof value !== 'object' || value.ok !== true) return null
  const normal = value.normal
  if (!normal || typeof normal !== 'object') return null
  const left = Number(normal.left)
  const top = Number(normal.top)
  const right = Number(normal.right)
  const bottom = Number(normal.bottom)
  if (![left, top, right, bottom].every(Number.isFinite)) return null
  if (right <= left || bottom <= top) return null
  return {
    showCmd: Number(value.showCmd) === 3 ? 3 : 1,
    normal: {
      left: Math.trunc(left),
      top: Math.trunc(top),
      right: Math.trunc(right),
      bottom: Math.trunc(bottom),
    },
  }
}

export async function spawnWatchdogProcess(config, dataDir, options = {}) {
  fs.mkdirSync(dataDir, { recursive: true })
  const configPath = path.join(dataDir, 'watchdog-config.json')
  const pidFile = path.join(dataDir, 'watchdog.pid')
  fs.rmSync(pidFile, { force: true })
  fs.writeFileSync(configPath, `${JSON.stringify({ ...config, watchdogPidFile: pidFile }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })

  const spawnImpl = options.spawn ?? spawn
  const stagePath = options.stagePath ?? STAGE_SCRIPT
  // Two hops on purpose: Host → detached stage → detached watchdog. The old
  // direct child was killed together with the Host during the actual restart,
  // leaving nobody to launch the replacement. The stage exits immediately,
  // so the watchdog is already an orphan by the time the Host goes away.
  const child = spawnImpl(process.execPath, [stagePath, configPath], {
    cwd: dataDir,
    stdio: 'ignore',
    windowsHide: true,
    detached: true,
  })

  await new Promise((resolve, reject) => {
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // The stage may have exited between the timeout and this call.
      }
      finish(new Error('重启引导进程没有在 5 秒内启动'))
    }, 5000)
    child.once('error', (error) => finish(error))
    child.once('spawn', () => {
      try {
        child.unref()
      } catch {
        // Ignore: an unref failure does not affect the detached stage.
      }
      finish()
    })
  })

  const readWatchdogPid = options.readWatchdogPid ?? (() => {
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim())
      return Number.isSafeInteger(pid) && pid > 0 ? pid : null
    } catch {
      return null
    }
  })
  const deadline = Date.now() + (options.pidFileWaitMs ?? 3000)
  for (;;) {
    const pid = readWatchdogPid()
    if (Number.isSafeInteger(pid) && pid > 0) return pid
    if (Date.now() >= deadline) throw new Error('重启看守进程没有报告启动成功')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

export function createRestartRuntime(options = {}) {
  const dataDir = options.dataDir || DEFAULT_DATA_DIR
  const stateFile = path.join(dataDir, 'state.json')
  const logFile = path.join(dataDir, 'restart.log')
  const placementFile = path.join(dataDir, 'window-placement.json')

  const desktop = options.isDesktop !== undefined ? Boolean(options.isDesktop) : isDesktopHost()
  const hostPid = options.hostPid !== undefined ? options.hostPid : process.pid
  const appPid = options.appPid !== undefined
    ? options.appPid
    : (desktop ? process.ppid : null)
  const launchedRecordId = options.launchedRecordId !== undefined
    ? (options.launchedRecordId || null)
    : takeLaunchRecordId()

  const bootWindowMs = options.bootWindowMs ?? BOOT_WINDOW_MS
  const noticeTtlMs = options.noticeTtlMs ?? NOTICE_TTL_MS
  const staleRequestMs = options.staleRequestMs ?? STALE_REQUEST_MS
  const killDelayMs = options.killDelayMs ?? 900
  const killVerifyMs = options.killVerifyMs ?? 4000

  const resolveAppMain = options.resolveAppMain ?? (() => validateDesktopAppMain(appPid))
  const capturePlacement = options.captureWindowPlacement ?? ((pid) => captureWindowPlacement(pid))
  const spawnWatchdog = options.spawnWatchdog ?? ((config) => spawnWatchdogProcess(config, dataDir))
  const terminateApp = options.terminateApp ?? ((pid) => process.kill(pid))
  const exitHost = options.exitHost ?? (() => process.exit(0))
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms))
  const isAlive = options.isAlive ?? isPidAlive

  let inFlight = false

  function log(message) {
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      fs.appendFileSync(logFile, `[${nowIso()}] [host ${hostPid}] ${message}\n`, 'utf8')
    } catch {
      // Logging must never break restart handling.
    }
  }

  function idle() {
    return idleState()
  }

  function readState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : idle()
    } catch (error) {
      if (error?.code !== 'ENOENT') log(`state read failed: ${errorText(error)}`)
      return idle()
    }
  }

  function writeState(state) {
    fs.mkdirSync(dataDir, { recursive: true })
    const tempFile = `${stateFile}.${process.pid}.tmp`
    fs.writeFileSync(tempFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    fs.renameSync(tempFile, stateFile)
  }

  function failRecord(id, message) {
    const current = readState()
    if (!current || current.id !== id || current.status !== 'requested') return
    const failed = {
      ...current,
      status: 'failed',
      failedAt: nowIso(),
      error: message,
      failureNotifiedAt: null,
    }
    try {
      writeState(failed)
      log(`restart ${id} failed: ${message}`)
    } catch (error) {
      log(`could not persist failed restart ${id}: ${errorText(error)}`)
    }
  }

  function getStatusPayload() {
    return {
      ok: true,
      service: NS,
      supported: desktop,
      currentHostPid: hostPid,
      state: viewState(readState()),
    }
  }

  function reconcileOnBoot() {
    const state = readState()
    if (!state || typeof state.id !== 'string' || state.status === 'idle') return
    if (state.status !== 'requested' && state.status !== 'booted' && state.status !== 'failed') return

    const now = Date.now()
    const requestedAge = now - Date.parse(state.requestedAt || '')

    if (state.status === 'requested') {
      const fromWatchdog = launchedRecordId !== null && launchedRecordId === state.id
      const differentApp = Number.isSafeInteger(appPid) && appPid > 0 && state.oldAppPid !== appPid
      const fresh = Number.isFinite(requestedAge) && requestedAge >= 0 && requestedAge <= bootWindowMs

      if (fromWatchdog && differentApp && fresh) {
        const booted = {
          ...state,
          status: 'booted',
          bootedAt: nowIso(),
          error: null,
          notifiedAt: null,
          failureNotifiedAt: null,
          newAppPid: appPid,
          newHostPid: hostPid,
        }
        try {
          writeState(booted)
          log(`reclaimed restart ${state.id} as booted (app ${appPid}, host ${hostPid})`)
        } catch (error) {
          log(`could not persist booted restart ${state.id}: ${errorText(error)}`)
        }
        return
      }

      if (Number.isFinite(requestedAge) && requestedAge > bootWindowMs) {
        failRecord(state.id, '新窗口没有在预期时间内启动，上次重启未完成')
        return
      }

      if (differentApp) {
        failRecord(state.id, '新实例不是由重启服务启动的，上次重启未完成')
      }
      return
    }

    const stamped = Date.parse(
      state.status === 'booted' ? (state.bootedAt || '') : (state.failedAt || state.requestedAt || ''),
    )
    const alreadyNotified = state.status === 'booted' ? Boolean(state.notifiedAt) : Boolean(state.failureNotifiedAt)
    if (!alreadyNotified && (!Number.isFinite(stamped) || now - stamped > noticeTtlMs)) {
      try {
        writeState(idle())
        log(`cleared stale ${state.status} notice from ${state.id}`)
      } catch (error) {
        log(`could not clear stale notice: ${errorText(error)}`)
      }
    }
  }

  async function requestRestart() {
    if (!desktop) {
      return {
        statusCode: 409,
        body: { ok: false, code: 'unsupported', message: '当前仅支持重启 Windows 桌面版 DeepSeek Harness' },
      }
    }
    if (inFlight) {
      return {
        statusCode: 409,
        body: { ok: false, code: 'busy', message: '已有重启请求正在处理中', state: viewState(readState()) },
      }
    }

    inFlight = true
    try {
      const previous = readState()
      if (previous?.status === 'requested') {
        const age = Date.now() - Date.parse(previous.requestedAt || '')
        if (previous.oldHostPid === hostPid && Number.isFinite(age) && age >= 0 && age < staleRequestMs) {
          return {
            statusCode: 200,
            body: {
              ok: true,
              alreadyInProgress: true,
              recordId: previous.id,
              state: viewState(previous),
            },
          }
        }
        try {
          writeState({
            ...previous,
            status: 'failed',
            failedAt: nowIso(),
            failureNotifiedAt: null,
            error: '上一次重启长时间没有结束，已被新的请求取代',
          })
        } catch (error) {
          log(`could not retire stale pending restart: ${errorText(error)}`)
        }
      }

      let validation
      try {
        validation = await resolveAppMain()
      } catch (error) {
        validation = { ok: false, reason: errorText(error) }
      }
      if (!validation?.ok || validation.appPid !== appPid) {
        return {
          statusCode: 409,
          body: {
            ok: false,
            code: 'unsupported',
            message: validation?.reason || '当前不是受支持的桌面应用主进程',
          },
        }
      }

      const id = randomUUID()
      let windowPlacement = null
      try {
        try {
          fs.rmSync(placementFile, { force: true })
        } catch {
          // A leftover placement file is harmless; capture below overwrites it.
        }
        const captured = await capturePlacement(appPid)
        windowPlacement = normalizeWindowPlacement(captured)
        if (windowPlacement) {
          const saved = {
            version: 1,
            capturedAt: nowIso(),
            appPid,
            ...windowPlacement,
          }
          fs.writeFileSync(placementFile, `${JSON.stringify(saved, null, 2)}\n`, 'utf8')
          const width = windowPlacement.normal.right - windowPlacement.normal.left
          const height = windowPlacement.normal.bottom - windowPlacement.normal.top
          log(
            `saved window placement for restart ${id} (showCmd ${windowPlacement.showCmd}, ` +
              `${windowPlacement.normal.left},${windowPlacement.normal.top} ${width}x${height})`,
          )
        } else {
          log(
            `window placement was not captured for restart ${id}: ` +
              `${captured?.reason || captured?.error || 'window did not report usable bounds'}; ` +
              'restart continues without restoring bounds',
          )
        }
      } catch (error) {
        windowPlacement = null
        log(
          `window placement capture failed for restart ${id}: ${errorText(error)}; ` +
            'restart continues without restoring bounds',
        )
      }

      const requestedAt = nowIso()
      const record = {
        version: 1,
        id,
        status: 'requested',
        requestedAt,
        oldAppPid: appPid,
        oldHostPid: hostPid,
        watchdogPid: null,
        error: null,
        notifiedAt: null,
        failureNotifiedAt: null,
      }

      try {
        writeState(record)
      } catch (error) {
        log(`could not persist restart request: ${errorText(error)}`)
        return {
          statusCode: 500,
          body: { ok: false, code: 'state_write_failed', message: `无法保存重启进度：${errorText(error)}` },
        }
      }

      const config = {
        recordId: id,
        appExe: process.execPath,
        appArgs: [],
        oldAppPid: appPid,
        oldHostPid: hostPid,
        statePath: stateFile,
        logPath: path.join(dataDir, 'watchdog.log'),
        focusScriptPath: FOCUS_SCRIPT,
        oldProcessTimeoutMs: 30_000,
        bootTimeoutMs: 120_000,
        launchAttempts: 4,
        launchRetryMs: 1500,
        focusTimeoutMs: 180_000,
        windowPlacementPath: windowPlacement ? placementFile : null,
      }

      let watchdogPid
      try {
        watchdogPid = await spawnWatchdog(config)
      } catch (error) {
        const message = `无法启动重启看守进程：${errorText(error)}`
        failRecord(id, message)
        return { statusCode: 500, body: { ok: false, code: 'watchdog_spawn_failed', message } }
      }

      try {
        const stamped = readState()
        if (stamped.id === id) writeState({ ...stamped, watchdogPid })
      } catch (error) {
        log(`could not stamp watchdog pid for ${id}: ${errorText(error)}`)
      }
      log(`restart ${id} accepted (watchdog ${watchdogPid}); old app ${appPid}, host ${hostPid}`)

      scheduleTermination(id, appPid)
      return {
        statusCode: 202,
        body: { ok: true, recordId: id, state: viewState(readState()) },
      }
    } finally {
      inFlight = false
    }
  }

  function scheduleExitWhenGone(id, targetPid) {
    schedule(() => {
      let alive = true
      try {
        alive = isAlive(targetPid)
      } catch {
        alive = true
      }
      if (alive) {
        failRecord(id, '旧应用未能在预期时间内退出')
        return
      }
      log(`old app ${targetPid} is gone; closing host ${hostPid}`)
      try {
        exitHost()
      } catch (error) {
        log(`could not exit old host: ${errorText(error)}`)
      }
    }, killVerifyMs)
  }

  function scheduleTermination(id, targetPid) {
    schedule(() => {
      let alreadyGone = false
      try {
        alreadyGone = !isAlive(targetPid)
      } catch {
        alreadyGone = false
      }
      if (alreadyGone) {
        log(`old app ${targetPid} was already gone; closing old host ${hostPid}`)
        try {
          exitHost()
        } catch (error) {
          log(`could not exit old host: ${errorText(error)}`)
        }
        return
      }
      try {
        terminateApp(targetPid)
      } catch (error) {
        if (error?.code === 'ESRCH') {
          log(`old app ${targetPid} disappeared before termination`)
          try {
            exitHost()
          } catch (exitError) {
            log(`could not exit old host: ${errorText(exitError)}`)
          }
          return
        }
        failRecord(id, `无法关闭旧应用：${errorText(error)}`)
        return
      }
      log(`termination requested for old app ${targetPid}`)
      scheduleExitWhenGone(id, targetPid)
    }, killDelayMs)
  }

  function ack(recordId) {
    if (typeof recordId !== 'string' || recordId.length === 0 || recordId.length > 128) {
      return {
        statusCode: 400,
        body: { ok: false, code: 'bad_record_id', message: '缺少有效的重启记录编号' },
      }
    }
    const state = readState()
    if (!state || state.id !== recordId) {
      return { statusCode: 200, body: { ok: true, ignored: true, state: viewState(state) } }
    }
    let next = state
    if (state.status === 'booted' && !state.notifiedAt) {
      next = { ...state, notifiedAt: nowIso() }
    } else if (state.status === 'failed' && !state.failureNotifiedAt) {
      next = { ...state, failureNotifiedAt: nowIso() }
    }
    if (next !== state) {
      try {
        writeState(next)
      } catch (error) {
        log(`could not acknowledge restart ${recordId}: ${errorText(error)}`)
        return {
          statusCode: 500,
          body: { ok: false, code: 'state_write_failed', message: `无法保存提示确认状态：${errorText(error)}` },
        }
      }
    }
    return { statusCode: 200, body: { ok: true, state: viewState(next) } }
  }

  return {
    log,
    getStatusPayload,
    reconcileOnBoot,
    requestRestart,
    ack,
  }
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.end(JSON.stringify(payload))
}

function sameOrigin(req) {
  const origin = req.headers?.origin
  if (!origin) return true
  try {
    const parsed = new URL(origin)
    const host = String(req.headers?.host || '').toLowerCase()
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && parsed.host.toLowerCase() === host
  } catch {
    return false
  }
}

function checkGuard(req) {
  if (String(req.headers?.['x-dsh-restart-center'] || '') !== '1') {
    return { code: 'forbidden', message: '缺少客户端标识' }
  }
  if (!sameOrigin(req)) {
    return { code: 'bad_origin', message: '请求来源不受信任' }
  }
  return null
}

async function readJsonBody(req) {
  const contentType = String(req.headers?.['content-type'] || '').toLowerCase()
  if (!contentType.startsWith('application/json')) {
    throw httpError(415, 'unsupported_media_type', '请求正文必须是 JSON')
  }
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) {
      throw httpError(413, 'body_too_large', '请求正文过大')
    }
    chunks.push(buffer)
  }
  if (total === 0) throw httpError(400, 'invalid_json', '请求正文不能为空')
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object')
    }
    return parsed
  } catch {
    throw httpError(400, 'invalid_json', '请求正文不是有效的 JSON 对象')
  }
}

function createStatusHandler(runtime) {
  return (req, res) => {
    try {
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET')
        sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Method not allowed' })
        return
      }
      const blocked = checkGuard(req)
      if (blocked) {
        sendJson(res, 403, { ok: false, ...blocked })
        return
      }
      sendJson(res, 200, runtime.getStatusPayload())
    } catch (error) {
      runtime.log(`status handler failed: ${errorText(error)}`)
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'internal_error', message: '内部错误' })
      else {
        try {
          res.end()
        } catch {
          // The socket is already gone.
        }
      }
    }
  }
}

function createRequestHandler(runtime) {
  return async (req, res) => {
    try {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST')
        sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Method not allowed' })
        return
      }
      const blocked = checkGuard(req)
      if (blocked) {
        sendJson(res, 403, { ok: false, ...blocked })
        return
      }
      const body = await readJsonBody(req)
      if (body.confirm !== true) {
        sendJson(res, 400, { ok: false, code: 'confirmation_required', message: '必须先确认才能重启' })
        return
      }
      const result = await runtime.requestRestart()
      sendJson(res, result.statusCode, result.body)
    } catch (error) {
      const statusCode = error?.statusCode || 500
      if (statusCode === 500) runtime.log(`request handler failed: ${errorText(error)}`)
      if (!res.headersSent) {
        sendJson(res, statusCode, {
          ok: false,
          code: error?.code || 'internal_error',
          message: statusCode === 500 ? '内部错误' : errorText(error),
        })
      } else {
        try {
          res.end()
        } catch {
          // The socket is already gone.
        }
      }
    }
  }
}

function createAckHandler(runtime) {
  return async (req, res) => {
    try {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST')
        sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: 'Method not allowed' })
        return
      }
      const blocked = checkGuard(req)
      if (blocked) {
        sendJson(res, 403, { ok: false, ...blocked })
        return
      }
      const body = await readJsonBody(req)
      const result = runtime.ack(body.recordId)
      sendJson(res, result.statusCode, result.body)
    } catch (error) {
      const statusCode = error?.statusCode || 500
      if (statusCode === 500) runtime.log(`ack handler failed: ${errorText(error)}`)
      if (!res.headersSent) {
        sendJson(res, statusCode, {
          ok: false,
          code: error?.code || 'internal_error',
          message: statusCode === 500 ? '内部错误' : errorText(error),
        })
      } else {
        try {
          res.end()
        } catch {
          // The socket is already gone.
        }
      }
    }
  }
}

export function apply(ctx) {
  const runtime = createRestartRuntime()
  try {
    runtime.reconcileOnBoot()
  } catch (error) {
    runtime.log(`boot reconciliation failed: ${errorText(error)}`)
  }
  const status = runtime.getStatusPayload()
  runtime.log(`mounted (supported ${status.supported}, state ${status.state.status})`)

  const disposers = [
    ctx.webServer.register({ path: ROUTES.status, kind: 'exact', auth: 'required', handler: createStatusHandler(runtime) }),
    ctx.webServer.register({ path: ROUTES.request, kind: 'exact', auth: 'required', handler: createRequestHandler(runtime) }),
    ctx.webServer.register({ path: ROUTES.ack, kind: 'exact', auth: 'required', handler: createAckHandler(runtime) }),
  ]
  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose?.()
      } catch {
        // One failed disposal must not keep the other routes alive.
      }
    }
  })
}
