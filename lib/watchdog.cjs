'use strict'

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const LAUNCH_ENV = 'DSH_RESTART_CENTER_LAUNCH_ID'
const configPath = process.argv[2]
let config = null

function note(message) {
  if (!config?.logPath) return
  try {
    fs.mkdirSync(path.dirname(config.logPath), { recursive: true })
    fs.appendFileSync(
      config.logPath,
      `[${new Date().toISOString()}] [${config.recordId || 'unknown'}] watchdog ${process.pid}: ${message}\n`,
      'utf8',
    )
  } catch {
    // Logging failures must not stop the restart.
  }
}

if (!configPath) {
  process.stderr.write('restart watchdog: missing config path\n')
  process.exit(2)
}

try {
  config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
} catch (error) {
  process.stderr.write(`restart watchdog: cannot read config: ${error.message}\n`)
  process.exit(2)
}

const recordId = typeof config.recordId === 'string' ? config.recordId : ''
const appExe = typeof config.appExe === 'string' ? config.appExe : ''
const appArgs = Array.isArray(config.appArgs) ? config.appArgs.map(String) : []
const oldAppPid = Number(config.oldAppPid)
const statePath = typeof config.statePath === 'string' ? config.statePath : ''

if (!recordId || !appExe || !statePath || !Number.isSafeInteger(oldAppPid) || oldAppPid <= 0) {
  note('invalid watchdog configuration')
  process.stderr.write('restart watchdog: invalid configuration\n')
  process.exit(2)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const oldProcessTimeoutMs = numberOr(config.oldProcessTimeoutMs, 30_000)
const bootTimeoutMs = numberOr(config.bootTimeoutMs, 120_000)
const launchAttempts = Math.max(1, Math.min(10, Math.trunc(numberOr(config.launchAttempts, 4))))
const launchRetryMs = numberOr(config.launchRetryMs, 1500)
const focusTimeoutMs = numberOr(config.focusTimeoutMs, 45_000)

function numberOr(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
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

function readState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function bootedState() {
  const state = readState()
  return state && state.id === recordId && state.status === 'booted' ? state : null
}

async function waitForOldProcessExit() {
  const deadline = Date.now() + oldProcessTimeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(oldAppPid)) return true
    await sleep(200)
  }
  return !isPidAlive(oldAppPid)
}

function launchChild(attempt) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  env[LAUNCH_ENV] = recordId

  let child
  try {
    // Do not pass windowsHide here. For a GUI app it sets STARTUPINFO's
    // show state to SW_HIDE, and Windows ignores the app's first ShowWindow
    // call; the native window then stays hidden until a second show/focus.
    // Also never pipe stdio: this watchdog exits once the app has booted, and
    // a closed pipe makes the still-running app throw EPIPE when it logs.
    child = spawn(appExe, appArgs, {
      cwd: path.dirname(appExe),
      detached: true,
      stdio: 'ignore',
      env,
    })
  } catch (error) {
    note(`launch attempt ${attempt} could not spawn: ${error.message}`)
    return { child: null, error }
  }

  let spawnError = null

  child.once('error', (error) => {
    spawnError = error
    note(`launch attempt ${attempt} emitted error: ${error.message}`)
  })
  child.once('close', (code, signal) => {
    note(`attempt ${attempt} pid ${child.pid ?? 'n/a'} closed (code ${code ?? 'null'}, signal ${signal ?? 'null'})`)
  })
  try {
    child.unref()
  } catch {
    // Ignore: the child is already independently detached.
  }
  note(`launch attempt ${attempt} started pid ${child.pid ?? 'n/a'}`)
  return { child, error: null, getSpawnError: () => spawnError }
}

function focusExe() {
  if (process.platform !== 'win32') return 'powershell.exe'
  const root = process.env.SystemRoot || 'C:\\Windows'
  const candidate = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return fs.existsSync(candidate) ? candidate : 'powershell.exe'
}

function runFocusScript(targetPid) {
  return new Promise((resolve) => {
    if (!config.focusScriptPath || !fs.existsSync(config.focusScriptPath)) {
      resolve(-1)
      return
    }
    let settled = false
    let child = null
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(code)
    }
    const timer = setTimeout(() => {
      try {
        child?.kill()
      } catch {
        // Ignore: PowerShell may have already exited.
      }
      finish(-1)
    }, 10_000)
    try {
      const focusArgs = [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        config.focusScriptPath,
        '-AppPid',
        String(targetPid),
      ]
      if (typeof config.windowPlacementPath === 'string' && config.windowPlacementPath) {
        focusArgs.push('-PlacementFile', config.windowPlacementPath)
      }
      const focusLogPath = path.join(
        path.dirname(config.logPath || config.statePath || process.cwd()),
        'focus.log',
      )
      focusArgs.push('-LogFile', focusLogPath)
      child = spawn(
        focusExe(),
        focusArgs,
        { stdio: 'ignore', windowsHide: true },
      )
      child.once('error', () => finish(-1))
      child.once('close', (code) => finish(code ?? 1))
    } catch {
      finish(-1)
    }
  })
}

async function bringWindowToFront(targetPid) {
  const deadline = Date.now() + focusTimeoutMs
  let lastCode = null
  if (typeof config.windowPlacementPath === 'string' && config.windowPlacementPath) {
    note(`will restore window placement from ${config.windowPlacementPath} before focusing pid ${targetPid}`)
  }
  while (Date.now() < deadline) {
    if (!isPidAlive(targetPid)) {
      note(`focus skipped: app pid ${targetPid} is gone`)
      return
    }
    const code = await runFocusScript(targetPid)
    lastCode = code
    if (code === 0) {
      note(`window brought to front (app pid ${targetPid})`)
      return
    }
    if (code === 2) {
      note(`focus skipped: app pid ${targetPid} is gone`)
      return
    }
    await sleep(500)
  }
  note(`focus not confirmed within ${focusTimeoutMs}ms (last exit ${lastCode ?? 'n/a'}); window left as is`)
}

async function main() {
  note(`watchdog started for restart ${recordId}; waiting for old app ${oldAppPid}`)

  if (!(await waitForOldProcessExit())) {
    note(`old app ${oldAppPid} is still alive after ${oldProcessTimeoutMs}ms; aborting launch`)
    return 1
  }
  note(`old app ${oldAppPid} is gone`)

  let booted = null
  for (let attempt = 1; attempt <= launchAttempts; attempt += 1) {
    booted = bootedState()
    if (booted) break

    const launchedAt = Date.now()
    const { child, error, getSpawnError } = launchChild(attempt)
    if (!child || error) {
      if (attempt < launchAttempts) {
        await sleep(launchRetryMs)
        continue
      }
      note(`could not launch the new app after ${attempt} attempts: ${error?.message || 'unknown error'}`)
      return 1
    }

    const deadline = launchedAt + bootTimeoutMs
    let timedOut = true
    while (Date.now() < deadline) {
      booted = bootedState()
      if (booted) {
        timedOut = false
        break
      }
      if (getSpawnError()) break
      if (child.exitCode !== null || child.signalCode !== null) {
        timedOut = false
        break
      }
      await sleep(250)
    }
    booted = bootedState()
    if (booted) break

    if (child.exitCode === null && child.signalCode === null) {
      if (timedOut && !getSpawnError()) {
        note(`attempt ${attempt} still running after ${bootTimeoutMs}ms but never marked booted; not starting another instance`)
        return 1
      }
    }

    const livedMs = Date.now() - launchedAt
    const code = child.exitCode
    const retryable = code === 0 || livedMs < 3000
    note(`attempt ${attempt} did not boot (exit code ${code ?? 'null'}, lived ${livedMs}ms, retryable ${retryable})`)
    if (!retryable) return 1
    if (attempt < launchAttempts) await sleep(launchRetryMs)
  }

  booted = bootedState()
  if (!booted) {
    note(`giving up after ${launchAttempts} attempts; restart ${recordId} was not confirmed`)
    return 1
  }

  const newAppPid = Number.isSafeInteger(booted.newAppPid) ? booted.newAppPid : null
  note(`restart ${recordId} confirmed booted (new app ${newAppPid ?? 'unknown'}, new host ${booted.newHostPid ?? 'unknown'})`)
  if (newAppPid) {
    await bringWindowToFront(newAppPid)
  }
  return 0
}

process.on('uncaughtException', (error) => {
  note(`uncaught exception: ${error?.stack || error}`)
  process.exit(1)
})
process.on('unhandledRejection', (error) => {
  note(`unhandled rejection: ${error?.stack || error}`)
  process.exit(1)
})

main().then((code) => {
  note(`watchdog exiting with code ${code}`)
  process.exit(code)
}).catch((error) => {
  note(`watchdog crashed: ${error?.stack || error}`)
  process.exit(1)
})
