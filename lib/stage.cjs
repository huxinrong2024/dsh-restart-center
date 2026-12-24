'use strict'

// Bootstrap hop between the Host and the watchdog. The Host spawns this file
// detached, this file spawns the watchdog detached, then exits at once. The
// watchdog is therefore no longer a direct child when the Host is terminated.
// Only Node built-ins are used, and DSH_RESTART_CENTER_LAUNCH_ID is removed
// from the child environment by watchdog.cjs before the new app is launched.

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const configPath = process.argv[2] || ''
let config = null

function note(message) {
  if (!config || typeof config.logPath !== 'string' || !config.logPath) return
  try {
    fs.mkdirSync(path.dirname(config.logPath), { recursive: true })
    fs.appendFileSync(
      config.logPath,
      `[${new Date().toISOString()}] [${config.recordId || 'stage'}] stage ${process.pid}: ${message}\n`,
      'utf8',
    )
  } catch {
    // The Host polls the pid file, so a log failure must not stop the stage.
  }
}

function writePid(pid) {
  if (typeof config?.watchdogPidFile !== 'string' || !config.watchdogPidFile) return
  try {
    fs.mkdirSync(path.dirname(config.watchdogPidFile), { recursive: true })
    fs.writeFileSync(config.watchdogPidFile, `${pid}\n`, 'utf8')
  } catch (error) {
    note(`could not write the watchdog pid file: ${error?.message || error}`)
  }
}

try {
  config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
} catch (error) {
  note(`could not read the watchdog config: ${error?.message || error}`)
  process.exit(2)
}

let finished = false
const finish = (code, pid) => {
  if (finished) return
  finished = true
  writePid(pid)
  process.exit(code)
}

try {
  const watchdogPath = path.join(__dirname, 'watchdog.cjs')
  const child = spawn(process.execPath, [watchdogPath, configPath], {
    cwd: __dirname,
    stdio: 'ignore',
    windowsHide: true,
    detached: true,
  })
  const timer = setTimeout(() => {
    note('timed out waiting for the watchdog to spawn')
    finish(1, 0)
  }, 5000)
  child.once('error', (error) => {
    clearTimeout(timer)
    note(`could not start the watchdog: ${error?.message || error}`)
    finish(1, 0)
  })
  child.once('spawn', () => {
    clearTimeout(timer)
    try {
      child.unref()
    } catch {
      // The stage exits right away regardless.
    }
    if (!Number.isSafeInteger(child.pid) || child.pid <= 0) {
      note('the watchdog started without a usable pid')
      finish(1, 0)
      return
    }
    note(`detached watchdog pid ${child.pid}`)
    finish(0, child.pid)
  })
} catch (error) {
  note(`could not spawn the watchdog: ${error?.message || error}`)
  finish(1, 0)
}
