import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-restart-center-tests-'))
process.env.DSH_HOME = path.join(testRoot, 'home')
const {
  apply,
  createRestartRuntime,
  idleState,
  normalizeWindowPlacement,
  ROUTES,
  spawnWatchdogProcess,
  verifyDesktopProcessIdentity,
  viewState,
} = await import('../index.js')

const here = path.dirname(fileURLToPath(import.meta.url))
const watchdogPath = path.join(here, '..', 'lib', 'watchdog.cjs')
const testDataRoot = path.join(testRoot, 'cases')
fs.mkdirSync(testDataRoot, { recursive: true })
let caseNumber = 0
let passed = 0

{
  const expectedName = path.basename(process.execPath)
  assert.deepEqual(
    verifyDesktopProcessIdentity(1234, expectedName, '"C:\\fake\\DeepSeek Harness.exe"'),
    { ok: true, appPid: 1234, appExe: process.execPath },
  )
  assert.equal(verifyDesktopProcessIdentity(1234, 'explorer.exe', 'explorer.exe').ok, false)
  assert.equal(verifyDesktopProcessIdentity(1234, expectedName, '"C:\\fake\\other-app.exe"').ok, false)
  passed += 1
  console.log('PASS desktop process identity checks')
}

function freshDir() {
  caseNumber += 1
  const dir = path.join(testDataRoot, String(caseNumber).padStart(2, '0'))
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function seed(dir, state) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

function readState(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
}

function iso(msAgo = 0) {
  return new Date(Date.now() - msAgo).toISOString()
}

function makeRuntime(dir, overrides = {}) {
  const records = { terminated: [], spawned: [], exits: 0 }
  const scheduled = []
  let alive = overrides.__alive ?? true
  const runtime = createRestartRuntime({
    dataDir: dir,
    isDesktop: true,
    hostPid: 40001,
    appPid: 40000,
    launchedRecordId: null,
    resolveAppMain: () => ({ ok: true, appPid: 40000, appExe: 'C:\\fake\\DeepSeek Harness.exe' }),
    captureWindowPlacement: async () => ({
      ok: true,
      appPid: 40000,
      showCmd: 1,
      normal: { left: 100, top: 80, right: 900, bottom: 680 },
    }),
    spawnWatchdog: async (config) => {
      records.spawned.push(config)
      return 55555
    },
    terminateApp: (pid) => {
      records.terminated.push(pid)
      alive = false
    },
    exitHost: () => {
      records.exits += 1
    },
    schedule: (fn, ms) => {
      scheduled.push({ fn, ms })
    },
    isAlive: () => alive,
    killDelayMs: 10,
    killVerifyMs: 20,
    ...overrides,
  })
  return {
    runtime,
    records,
    scheduled,
    isAlive: () => alive,
    setAlive: (value) => {
      alive = value
    },
  }
}

function runScheduled(scheduled) {
  const task = scheduled.shift()
  assert.ok(task, 'expected a scheduled task')
  task.fn()
}

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`PASS ${name}\n`)
  } catch (error) {
    process.stderr.write(`FAIL ${name}\n${error?.stack || error}\n`)
    process.exitCode = 1
    throw error
  }
}

function requestedState(id, overrides = {}) {
  return {
    version: 1,
    id,
    status: 'requested',
    requestedAt: iso(),
    oldAppPid: 40000,
    oldHostPid: 40001,
    watchdogPid: null,
    error: null,
    notifiedAt: null,
    failureNotifiedAt: null,
    ...overrides,
  }
}

function invoke(handler, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = {
      method,
      headers,
      async *[Symbol.asyncIterator]() {
        if (body) yield Buffer.from(body, 'utf8')
      },
    }
    const res = {
      statusCode: 0,
      headersSent: false,
      headers: {},
      body: '',
      setHeader(name, value) {
        this.headers[name.toLowerCase()] = value
      },
      end(data = '') {
        this.body = String(data)
        this.headersSent = true
        resolve({ statusCode: this.statusCode, headers: this.headers, body: this.body ? JSON.parse(this.body) : null })
      },
    }
    Promise.resolve(handler(req, res)).catch(reject)
  })
}

const tests = []
function add(name, fn) {
  tests.push({ name, fn })
}

add('state helpers', () => {
  assert.deepEqual(idleState(), { version: 1, id: null, status: 'idle' })
  const view = viewState({
    id: 'x',
    status: 'booted',
    requestedAt: '2026-01-01T00:00:00.000Z',
    bootedAt: '2026-01-01T00:00:01.000Z',
    oldHostPid: 123,
    extra: 'must not leak',
  })
  assert.equal(view.id, 'x')
  assert.equal(view.status, 'booted')
  assert.equal(view.oldHostPid, 123)
  assert.equal(Object.hasOwn(view, 'extra'), false)
  assert.equal(viewState(null).status, 'idle')
})

add('a clean app start does not claim a pending restart', () => {
  const dir = freshDir()
  seed(dir, requestedState('pending-1'))
  const { runtime } = makeRuntime(dir, { appPid: 50000, hostPid: 50001 })
  runtime.reconcileOnBoot()
  const state = readState(dir)
  assert.equal(state.status, 'failed')
  assert.equal(state.failureNotifiedAt, null)
  assert.match(state.error, /不是由重启服务启动/)
})

add('the launched app reclaims a fresh pending restart as booted', () => {
  const dir = freshDir()
  seed(dir, requestedState('pending-2'))
  const { runtime } = makeRuntime(dir, {
    appPid: 50000,
    hostPid: 50001,
    launchedRecordId: 'pending-2',
  })
  runtime.reconcileOnBoot()
  const state = readState(dir)
  assert.equal(state.status, 'booted')
  assert.equal(state.newAppPid, 50000)
  assert.equal(state.newHostPid, 50001)
  assert.equal(state.notifiedAt, null)
  assert.equal(state.failureNotifiedAt, null)
  assert.equal(state.error, null)
  assert.ok(Number.isFinite(Date.parse(state.bootedAt)))
})

add('a pending restart older than the boot window fails', () => {
  const dir = freshDir()
  seed(dir, requestedState('pending-3', { requestedAt: iso(20_000) }))
  const { runtime } = makeRuntime(dir, {
    appPid: 50000,
    hostPid: 50001,
    launchedRecordId: 'pending-3',
    bootWindowMs: 1000,
  })
  runtime.reconcileOnBoot()
  const state = readState(dir)
  assert.equal(state.status, 'failed')
  assert.match(state.error, /没有在预期时间内启动/)
})

add('stale unnoticed successful and failed notices are cleared', () => {
  const bootDir = freshDir()
  seed(bootDir, {
    ...requestedState('booted-old'),
    status: 'booted',
    bootedAt: iso(5000),
    notifiedAt: null,
  })
  const boot = makeRuntime(bootDir, { noticeTtlMs: 1000 })
  boot.runtime.reconcileOnBoot()
  assert.equal(readState(bootDir).status, 'idle')

  const failedDir = freshDir()
  seed(failedDir, {
    ...requestedState('failed-old'),
    status: 'failed',
    failedAt: iso(5000),
    failureNotifiedAt: null,
  })
  const failed = makeRuntime(failedDir, { noticeTtlMs: 1000 })
  failed.runtime.reconcileOnBoot()
  assert.equal(readState(failedDir).status, 'idle')

  const keptDir = freshDir()
  seed(keptDir, {
    ...requestedState('booted-notified'),
    status: 'booted',
    bootedAt: iso(5000),
    notifiedAt: iso(4000),
  })
  const kept = makeRuntime(keptDir, { noticeTtlMs: 1000 })
  kept.runtime.reconcileOnBoot()
  assert.equal(readState(keptDir).status, 'booted')
})

add('request: confirm, duplicate request, termination and host exit', async () => {
  const dir = freshDir()
  const ctx = makeRuntime(dir)
  const first = await ctx.runtime.requestRestart()
  assert.equal(first.statusCode, 202)
  assert.equal(first.body.ok, true)
  assert.ok(typeof first.body.recordId === 'string' && first.body.recordId.length > 10)
  assert.equal(first.body.state.status, 'requested')
  const state = readState(dir)
  assert.equal(state.id, first.body.recordId)
  assert.equal(state.status, 'requested')
  assert.equal(state.oldAppPid, 40000)
  assert.equal(state.oldHostPid, 40001)
  assert.equal(state.watchdogPid, 55555)
  assert.equal(state.notifiedAt, null)
  assert.equal(ctx.records.spawned.length, 1)
  const config = ctx.records.spawned[0]
  assert.equal(config.recordId, first.body.recordId)
  assert.equal(config.appExe, process.execPath)
  assert.deepEqual(config.appArgs, [])
  assert.equal(config.oldAppPid, 40000)
  assert.equal(config.oldHostPid, 40001)
  assert.equal(config.statePath, path.join(dir, 'state.json'))
  assert.ok(config.logPath.endsWith('watchdog.log'))
  assert.equal(config.windowPlacementPath, path.join(dir, 'window-placement.json'))
  const placement = JSON.parse(fs.readFileSync(config.windowPlacementPath, 'utf8'))
  assert.equal(placement.showCmd, 1)
  assert.deepEqual(placement.normal, { left: 100, top: 80, right: 900, bottom: 680 })

  const second = await ctx.runtime.requestRestart()
  assert.equal(second.statusCode, 200)
  assert.equal(second.body.alreadyInProgress, true)
  assert.equal(second.body.recordId, first.body.recordId)
  assert.equal(ctx.records.spawned.length, 1)
  assert.equal(ctx.scheduled.length, 1)
  assert.equal(ctx.scheduled[0].ms, 10)

  runScheduled(ctx.scheduled)
  assert.deepEqual(ctx.records.terminated, [40000])
  assert.equal(ctx.records.exits, 0)
  assert.equal(ctx.scheduled.length, 1)
  assert.equal(ctx.scheduled[0].ms, 20)

  runScheduled(ctx.scheduled)
  assert.equal(ctx.records.exits, 1)
  assert.equal(readState(dir).status, 'requested')
})

add('request: concurrent request while validation is in flight is busy', async () => {
  const dir = freshDir()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const ctx = makeRuntime(dir, {
    resolveAppMain: async () => {
      await gate
      return { ok: true, appPid: 40000, appExe: 'C:\\fake\\DeepSeek Harness.exe' }
    },
  })
  const pending = ctx.runtime.requestRestart()
  await Promise.resolve()
  const busy = await ctx.runtime.requestRestart()
  assert.equal(busy.statusCode, 409)
  assert.equal(busy.body.code, 'busy')
  release()
  const ok = await pending
  assert.equal(ok.statusCode, 202)
  assert.equal(ctx.records.spawned.length, 1)
})

add('request: unsupported or unverified hosts never spawn a watchdog', async () => {
  const nonDesktopDir = freshDir()
  const nonDesktop = makeRuntime(nonDesktopDir, { isDesktop: false })
  const unsupported = await nonDesktop.runtime.requestRestart()
  assert.equal(unsupported.statusCode, 409)
  assert.equal(unsupported.body.code, 'unsupported')
  assert.equal(nonDesktop.records.spawned.length, 0)

  const wrongPidDir = freshDir()
  const wrongPid = makeRuntime(wrongPidDir, {
    resolveAppMain: () => ({ ok: true, appPid: 12345, appExe: 'x' }),
  })
  const mismatch = await wrongPid.runtime.requestRestart()
  assert.equal(mismatch.statusCode, 409)
  assert.equal(mismatch.body.code, 'unsupported')
  assert.equal(wrongPid.records.spawned.length, 0)
  assert.equal(wrongPid.records.terminated.length, 0)

  const rejectedDir = freshDir()
  const rejected = makeRuntime(rejectedDir, {
    resolveAppMain: () => ({ ok: false, reason: '不是桌面应用' }),
  })
  const refused = await rejected.runtime.requestRestart()
  assert.equal(refused.statusCode, 409)
  assert.equal(refused.body.code, 'unsupported')
  assert.equal(refused.body.message, '不是桌面应用')
  assert.equal(rejected.records.spawned.length, 0)
})

add('request: watchdog spawn failure is recorded and visible', async () => {
  const dir = freshDir()
  const ctx = makeRuntime(dir, {
    spawnWatchdog: async () => {
      throw new Error('spawn denied')
    },
  })
  const result = await ctx.runtime.requestRestart()
  assert.equal(result.statusCode, 500)
  assert.equal(result.body.code, 'watchdog_spawn_failed')
  assert.match(result.body.message, /spawn denied/)
  const state = readState(dir)
  assert.equal(state.status, 'failed')
  assert.match(state.error, /spawn denied/)
  assert.equal(state.failureNotifiedAt, null)
  assert.equal(ctx.records.terminated.length, 0)
  assert.equal(ctx.records.exits, 0)
})

add('request: a stale pending record is retired and replaced', async () => {
  const dir = freshDir()
  seed(dir, requestedState('stale-1', { requestedAt: iso(20_000) }))
  const ctx = makeRuntime(dir, { staleRequestMs: 1000 })
  const result = await ctx.runtime.requestRestart()
  assert.equal(result.statusCode, 202)
  assert.notEqual(result.body.recordId, 'stale-1')
  const state = readState(dir)
  assert.equal(state.status, 'requested')
  assert.equal(state.id, result.body.recordId)
  assert.equal(ctx.records.spawned.length, 1)
})

add('termination: refused kill records a failure; already-gone app closes host', async () => {
  const refusedDir = freshDir()
  const refused = makeRuntime(refusedDir, {
    terminateApp: () => {
      const error = new Error('access denied')
      error.code = 'EPERM'
      throw error
    },
  })
  const accepted = await refused.runtime.requestRestart()
  assert.equal(accepted.statusCode, 202)
  runScheduled(refused.scheduled)
  const failedState = readState(refusedDir)
  assert.equal(failedState.status, 'failed')
  assert.match(failedState.error, /无法关闭旧应用/)
  assert.equal(refused.records.exits, 0)
  assert.equal(refused.scheduled.length, 0)
  assert.equal(refused.records.exits, 0)

  const goneDir = freshDir()
  const gone = makeRuntime(goneDir, { __alive: false })
  const acceptedGone = await gone.runtime.requestRestart()
  assert.equal(acceptedGone.statusCode, 202)
  runScheduled(gone.scheduled)
  assert.equal(gone.records.terminated.length, 0)
  assert.equal(gone.records.exits, 1)
  assert.equal(readState(goneDir).status, 'requested')
})

add('ack: booted and failed notices can each be acknowledged once', () => {
  const bootDir = freshDir()
  seed(bootDir, {
    ...requestedState('boot-ack'),
    status: 'booted',
    bootedAt: iso(),
    notifiedAt: null,
  })
  const boot = makeRuntime(bootDir)
  const first = boot.runtime.ack('boot-ack')
  assert.equal(first.statusCode, 200)
  assert.equal(first.body.ok, true)
  assert.ok(first.body.state.notifiedAt)
  assert.equal(first.body.state.status, 'booted')
  const stamped = first.body.state.notifiedAt
  const second = boot.runtime.ack('boot-ack')
  assert.equal(second.body.state.notifiedAt, stamped)
  const ignored = boot.runtime.ack('unknown-record')
  assert.equal(ignored.statusCode, 200)
  assert.equal(ignored.body.ignored, true)
  const bad = boot.runtime.ack('')
  assert.equal(bad.statusCode, 400)
  assert.equal(bad.body.code, 'bad_record_id')

  const failedDir = freshDir()
  seed(failedDir, {
    ...requestedState('fail-ack'),
    status: 'failed',
    failedAt: iso(),
    failureNotifiedAt: null,
    error: 'x',
  })
  const failed = makeRuntime(failedDir)
  const ack = failed.runtime.ack('fail-ack')
  assert.equal(ack.statusCode, 200)
  assert.ok(ack.body.state.failureNotifiedAt)
})

add('apply: three guarded routes are registered and disposed; request guards hold', async () => {
  const routes = []
  let disposed = 0
  let cleanup = null
  const fakeCtx = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          disposed += 1
        }
      },
    },
    effect(fn) {
      cleanup = fn()
    },
  }
  apply(fakeCtx)
  assert.deepEqual(routes.map((route) => route.path), [ROUTES.status, ROUTES.request, ROUTES.ack])
  assert.ok(routes.every((route) => route.kind === 'exact'))
  assert.ok(routes.every((route) => route.auth === 'required'))
  assert.equal(typeof cleanup, 'function')

  const statusHandler = routes.find((route) => route.path === ROUTES.status).handler
  const requestHandler = routes.find((route) => route.path === ROUTES.request).handler
  const ackHandler = routes.find((route) => route.path === ROUTES.ack).handler

  const forbidden = await invoke(statusHandler)
  assert.equal(forbidden.statusCode, 403)
  assert.equal(forbidden.body.code, 'forbidden')

  const allowed = await invoke(statusHandler, { headers: { 'x-dsh-restart-center': '1' } })
  assert.equal(allowed.statusCode, 200)
  assert.equal(allowed.body.ok, true)
  assert.equal(allowed.body.supported, false)
  assert.equal(allowed.body.currentHostPid, process.pid)
  assert.equal(allowed.headers['cache-control'], 'no-store')

  const wrongMethod = await invoke(requestHandler, { headers: { 'x-dsh-restart-center': '1' } })
  assert.equal(wrongMethod.statusCode, 405)
  assert.equal(wrongMethod.headers.allow, 'POST')

  const badOrigin = await invoke(requestHandler, {
    method: 'POST',
    headers: { 'x-dsh-restart-center': '1', origin: 'https://evil.example', host: '127.0.0.1:20191' },
    body: JSON.stringify({ confirm: true }),
  })
  assert.equal(badOrigin.statusCode, 403)
  assert.equal(badOrigin.body.code, 'bad_origin')

  const noConfirm = await invoke(requestHandler, {
    method: 'POST',
    headers: {
      'x-dsh-restart-center': '1',
      'content-type': 'application/json',
      origin: 'http://127.0.0.1:20191',
      host: '127.0.0.1:20191',
    },
    body: JSON.stringify({ confirm: false }),
  })
  assert.equal(noConfirm.statusCode, 400)
  assert.equal(noConfirm.body.code, 'confirmation_required')

  const sameOriginConfirm = await invoke(requestHandler, {
    method: 'POST',
    headers: {
      'x-dsh-restart-center': '1',
      'content-type': 'application/json',
      origin: 'http://127.0.0.1:20191',
      host: '127.0.0.1:20191',
    },
    body: JSON.stringify({ confirm: true }),
  })
  assert.equal(sameOriginConfirm.statusCode, 409)
  assert.equal(sameOriginConfirm.body.code, 'unsupported')

  const badAck = await invoke(ackHandler, {
    method: 'POST',
    headers: { 'x-dsh-restart-center': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ recordId: '' }),
  })
  assert.equal(badAck.statusCode, 400)
  assert.equal(badAck.body.code, 'bad_record_id')

  cleanup()
  assert.equal(disposed, 3)
})

add('watchdog: retries an early exit, clears ELECTRON_RUN_AS_NODE, and observes boot', async () => {
  const dir = freshDir()
  const statePath = path.join(dir, 'state.json')
  const logPath = path.join(dir, 'watchdog.log')
  const infoFile = path.join(dir, 'attempts.json')
  const fakeApp = path.join(dir, 'fake-app.cjs')
  const recordId = 'watchdog-test-record'
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
  assert.ok(Number.isSafeInteger(dead.pid) && dead.pid > 0)

  fs.writeFileSync(fakeApp, `
const fs = require('node:fs')
const [infoFile, statePath, recordId] = process.argv.slice(2)
let attempts = []
try { attempts = JSON.parse(fs.readFileSync(infoFile, 'utf8')) } catch {}
attempts.push({
  attempt: attempts.length + 1,
  pid: process.pid,
  launchId: process.env.DSH_RESTART_CENTER_LAUNCH_ID || null,
  electronRunAsNode: Object.prototype.hasOwnProperty.call(process.env, 'ELECTRON_RUN_AS_NODE'),
})
fs.writeFileSync(infoFile, JSON.stringify(attempts, null, 2))
if (attempts.length < 2) {
  setTimeout(() => process.exit(0), 40)
} else {
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  const booted = {
    ...state,
    status: 'booted',
    bootedAt: new Date().toISOString(),
    notifiedAt: null,
    failureNotifiedAt: null,
    error: null,
    newAppPid: process.pid,
    newHostPid: 77777,
  }
  fs.writeFileSync(statePath, JSON.stringify(booted, null, 2))
  setTimeout(() => process.exit(0), 500)
}
`, 'utf8')
  fs.writeFileSync(statePath, JSON.stringify({
    version: 1,
    id: recordId,
    status: 'requested',
    requestedAt: iso(),
    oldAppPid: dead.pid,
    oldHostPid: 1234,
    watchdogPid: null,
    error: null,
    notifiedAt: null,
    failureNotifiedAt: null,
  }, null, 2), 'utf8')
  const configPath = path.join(dir, 'watchdog-config.json')
  fs.writeFileSync(configPath, JSON.stringify({
    recordId,
    appExe: process.execPath,
    appArgs: [fakeApp, infoFile, statePath, recordId],
    oldAppPid: dead.pid,
    oldHostPid: 1234,
    statePath,
    logPath,
    focusScriptPath: '',
    oldProcessTimeoutMs: 5000,
    bootTimeoutMs: 5000,
    launchAttempts: 3,
    launchRetryMs: 250,
    focusTimeoutMs: 500,
  }, null, 2), 'utf8')

  const previousNodeFlag = process.env.ELECTRON_RUN_AS_NODE
  process.env.ELECTRON_RUN_AS_NODE = '1'
  let code
  try {
    code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [watchdogPath, configPath], {
        stdio: 'ignore',
        windowsHide: true,
      })
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error('watchdog test timed out'))
      }, 15_000)
      child.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.once('close', (exitCode) => {
        clearTimeout(timer)
        resolve(exitCode)
      })
    })
  } finally {
    if (previousNodeFlag === undefined) delete process.env.ELECTRON_RUN_AS_NODE
    else process.env.ELECTRON_RUN_AS_NODE = previousNodeFlag
  }
  assert.equal(code, 0)
  const booted = readState(dir)
  assert.equal(booted.status, 'booted')
  assert.equal(booted.id, recordId)
  assert.equal(booted.newHostPid, 77777)
  const attempts = JSON.parse(fs.readFileSync(infoFile, 'utf8'))
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts.map((item) => item.attempt), [1, 2])
  assert.ok(attempts.every((item) => item.launchId === recordId))
  assert.ok(attempts.every((item) => item.electronRunAsNode === false))
  assert.match(fs.readFileSync(logPath, 'utf8'), /watchdog exiting with code 0/)
})

add('window placement: invalid rectangles are ignored', () => {
  assert.equal(normalizeWindowPlacement({ ok: true, showCmd: 1, normal: { left: 100, top: 100, right: 100, bottom: 200 } }), null)
  assert.equal(normalizeWindowPlacement({ ok: false, reason: 'no-window' }), null)
  assert.equal(normalizeWindowPlacement({ ok: true, showCmd: 1, normal: { left: 0, top: 0, right: 0, bottom: -10 } }), null)
  assert.deepEqual(
    normalizeWindowPlacement({ ok: true, showCmd: 9, normal: { left: '1', top: 2, right: 90, bottom: 80 } }),
    { showCmd: 1, normal: { left: 1, top: 2, right: 90, bottom: 80 } },
  )
})

add('window placement: maximized state is kept and minimized becomes normal', async () => {
  const maxDir = freshDir()
  const maxCtx = makeRuntime(maxDir, {
    captureWindowPlacement: async () => ({
      ok: true,
      showCmd: 3,
      normal: { left: 10, top: 20, right: 810, bottom: 620 },
    }),
  })
  const maxResult = await maxCtx.runtime.requestRestart()
  assert.equal(maxResult.statusCode, 202)
  assert.ok(maxCtx.records.spawned[0].windowPlacementPath)
  const maxPlacement = JSON.parse(fs.readFileSync(maxCtx.records.spawned[0].windowPlacementPath, 'utf8'))
  assert.equal(maxPlacement.showCmd, 3)
  assert.deepEqual(maxPlacement.normal, { left: 10, top: 20, right: 810, bottom: 620 })

  const minDir = freshDir()
  const minCtx = makeRuntime(minDir, {
    captureWindowPlacement: async () => ({
      ok: true,
      showCmd: 2,
      normal: { left: -800, top: 40, right: 400, bottom: 700 },
    }),
  })
  const minResult = await minCtx.runtime.requestRestart()
  assert.equal(minResult.statusCode, 202)
  const minPlacement = JSON.parse(fs.readFileSync(minCtx.records.spawned[0].windowPlacementPath, 'utf8'))
  assert.equal(minPlacement.showCmd, 1)
  assert.deepEqual(minPlacement.normal, { left: -800, top: 40, right: 400, bottom: 700 })
})

add('window placement: capture failure never blocks the restart', async () => {
  const dir = freshDir()
  const ctx = makeRuntime(dir, {
    captureWindowPlacement: async () => ({ ok: false, reason: 'no-window' }),
  })
  const result = await ctx.runtime.requestRestart()
  assert.equal(result.statusCode, 202)
  assert.equal(ctx.records.spawned[0].windowPlacementPath, null)
  assert.equal(fs.existsSync(path.join(dir, 'window-placement.json')), false)
  assert.match(fs.readFileSync(path.join(dir, 'restart.log'), 'utf8'), /restart continues without restoring bounds/)

  const thrownCtx = makeRuntime(freshDir(), {
    captureWindowPlacement: async () => {
      throw new Error('capture exploded')
    },
  })
  const thrown = await thrownCtx.runtime.requestRestart()
  assert.equal(thrown.statusCode, 202)
  assert.equal(thrownCtx.records.spawned[0].windowPlacementPath, null)
})

for (const item of tests) {
  await test(item.name, item.fn)
}

{
  const watchdogSource = fs.readFileSync(path.resolve('lib/watchdog.cjs'), 'utf8')
  const launchBlock = watchdogSource.slice(
    watchdogSource.indexOf('child = spawn(appExe, appArgs, {'),
    watchdogSource.indexOf('})', watchdogSource.indexOf('child = spawn(appExe, appArgs, {')) + 2,
  )
  assert.match(launchBlock, /detached: true/)
  assert.match(launchBlock, /stdio: 'ignore'/)
  assert.equal(/windowsHide/.test(launchBlock), false)
  assert.equal(/pipe/.test(launchBlock), false)
  passed += 1
  console.log('PASS replacement app keeps its first window show and ignores stdio (no EPIPE after watchdog exit)')
}

{
  const dir = freshDir()
  let captured = null
  const child = new EventEmitter()
  child.pid = 4242
  child.unref = () => {}
  child.kill = () => {}
  const pid = await spawnWatchdogProcess({ recordId: 'r' }, dir, {
    stagePath: 'fake-stage.cjs',
    readWatchdogPid: () => 4243,
    spawn: (command, args, options) => {
      captured = { command, args, options }
      queueMicrotask(() => child.emit('spawn'))
      return child
    },
  })
  assert.equal(pid, 4243)
  assert.equal(captured.options.detached, true)
  assert.equal(captured.options.windowsHide, true)
  assert.equal(captured.options.stdio, 'ignore')
  assert.equal(captured.args[0], 'fake-stage.cjs')
  assert.equal(captured.args[1], path.join(dir, 'watchdog-config.json'))
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'watchdog-config.json'), 'utf8')).watchdogPidFile, path.join(dir, 'watchdog.pid'))
  assert.match(fs.readFileSync(path.resolve('lib/stage.cjs'), 'utf8'), /detached: true/)
  passed += 1
  console.log('PASS watchdog is spawned through a detached stage so it survives Host exit')
}

process.stdout.write(`\n${passed} smoke tests passed. Temp files: ${testRoot}\n`)
