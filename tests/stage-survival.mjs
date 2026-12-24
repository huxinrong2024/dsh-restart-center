// Integration check for the Host → stage → watchdog hand-off. It uses copies
// of stage.cjs with a harmless fake watchdog so the real app is never touched.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const stageSource = path.resolve(testDir, '..', 'lib', 'stage.cjs')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-restart-stage-'))
const runDir = path.join(dir, 'run')
fs.mkdirSync(runDir, { recursive: true })
fs.copyFileSync(stageSource, path.join(runDir, 'stage.cjs'))

fs.writeFileSync(path.join(runDir, 'watchdog.cjs'), `'use strict'
const fs = require('node:fs')
const path = require('node:path')
fs.writeFileSync(path.join(__dirname, 'fake-heartbeat.txt'), String(process.pid))
setInterval(() => {}, 1000)
setTimeout(() => process.exit(0), 15000)
`, 'utf8')

fs.writeFileSync(path.join(runDir, 'parent.cjs'), `'use strict'
const { spawn } = require('node:child_process')
const path = require('node:path')
const child = spawn(process.execPath, [path.join(__dirname, 'stage.cjs'), process.argv[2]], {
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
  cwd: __dirname,
})
child.unref()
child.once('spawn', () => process.exit(0))
child.once('error', () => process.exit(1))
`, 'utf8')

const logPath = path.join(runDir, 'watchdog.log')
const pidFile = path.join(runDir, 'watchdog.pid')
const configPath = path.join(runDir, 'watchdog-config.json')
fs.writeFileSync(configPath, JSON.stringify({ recordId: 'stage-test', logPath, watchdogPidFile: pidFile }), 'utf8')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const deadline = Date.now() + 8000
let pid = null
try {
  execFileSync(process.execPath, [path.join(runDir, 'parent.cjs'), configPath], { timeout: 5000 })
  while (Date.now() < deadline) {
    if (fs.existsSync(pidFile) && fs.existsSync(path.join(runDir, 'fake-heartbeat.txt'))) {
      const candidate = Number(fs.readFileSync(pidFile, 'utf8').trim())
      const heartbeat = Number(fs.readFileSync(path.join(runDir, 'fake-heartbeat.txt'), 'utf8').trim())
      if (Number.isSafeInteger(candidate) && candidate > 0 && candidate === heartbeat) {
        pid = candidate
        break
      }
    }
    await sleep(50)
  }
  assert.ok(pid, 'stage should report the detached watchdog pid')
  // The parent Node process has already exited; stage has exited too. If the
  // watchdog is still alive now, the double-hop survived the whole chain.
  assert.doesNotThrow(() => process.kill(pid, 0), 'fake watchdog should survive parent and stage exit')
  assert.match(fs.readFileSync(logPath, 'utf8'), new RegExp(`stage .*detached watchdog pid ${pid}`))
  console.log(`PASS stage bootstraps a detached watchdog that survives parent exit (pid ${pid})`)
} finally {
  if (pid) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // The fake watchdog exits on its own after 15 seconds.
    }
  }
}
