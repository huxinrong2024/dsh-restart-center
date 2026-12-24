window.__ModuleLoader__.load({
  id: 'dsh-restart-center',
  factory(require) {
    const React = require('react')
    const {
      useCallback,
      useEffect,
      useMemo,
      useRef,
      useSyncExternalStore,
    } = React
    const h = React.createElement

    const NS = 'dsh-restart-center'
    const ROUTES = {
      status: `/${NS}/status`,
      request: `/${NS}/request`,
      ack: `/${NS}/ack`,
    }
    const POLL_INTERVAL_MS = 800
    const POLL_TIMEOUT_MS = 150 * 1000
    // Keep the result notice on screen until the user closes it. The window
    // may take a while to be restored/foregrounded after the boot is observed,
    // and a short auto-dismiss can make the notice disappear before it is seen.
    const SUCCESS_TOAST_MS = 0
    const FAILURE_TOAST_MS = 0

    const TEXT = {
      zh: {
        'trigger.label': '重启 DeepSeek Harness',
        'confirm.title': '要重启 DeepSeek Harness 吗？',
        'confirm.body': '当前窗口会关闭，随后自动重新打开。正在运行的任务会中断，请确认后再继续。',
        'confirm.cancel': '取消',
        'confirm.restart': '重启',
        'confirm.restarting': '正在准备重启…',
        'restarting.title': '正在重启 DeepSeek Harness…',
        'restarting.body': '窗口会先关闭，随后自动打开。请稍候，完成后会给出提示。',
        'success.title': '重启成功',
        'success.body': 'DeepSeek Harness 已重新启动。',
        'failureNotice.title': '上次重启没有完成',
        'failureNotice.body': '上次的重启没有走到新窗口，可以再点一次左下角的重启按钮。',
        'toast.dismiss': '关闭提示',
        'error.title': '重启没有完成',
        'error.title.unsupported': '当前窗口不支持自动重启',
        'error.title.request': '无法发起重启',
        'error.title.timeout': '等待重启超时',
        'error.title.failed': '重启没有完成',
        'error.title.lost': '重启状态丢失',
        'error.unsupported': '当前窗口不支持自动重启，请使用 Windows 桌面版 DeepSeek Harness。',
        'error.request': '重启请求没有发出去。当前窗口仍可继续使用，请稍后重试。',
        'error.timeout': '等待新窗口超时。当前窗口仍可使用，请关闭提示后再试一次。',
        'error.failed': 'DeepSeek Harness 没有完成重启。当前窗口仍可继续使用，请关闭提示后再试一次。',
        'error.lost': '重启状态丢失了。请关闭提示后再试一次。',
        'error.close': '关闭',
      },
      en: {
        'trigger.label': 'Restart DeepSeek Harness',
        'confirm.title': 'Restart DeepSeek Harness?',
        'confirm.body': 'This window will close and reopen automatically. Running tasks will be interrupted. Continue?',
        'confirm.cancel': 'Cancel',
        'confirm.restart': 'Restart',
        'confirm.restarting': 'Preparing to restart…',
        'restarting.title': 'Restarting DeepSeek Harness…',
        'restarting.body': 'The window will close and reopen automatically. A notice will appear when it is ready.',
        'success.title': 'Restart complete',
        'success.body': 'DeepSeek Harness is running again.',
        'failureNotice.title': 'The last restart did not finish',
        'failureNotice.body': 'The window did not come back from the last restart. You can press the restart button at the bottom left to try again.',
        'toast.dismiss': 'Dismiss',
        'error.title': 'Restart did not finish',
        'error.title.unsupported': 'Automatic restart is unavailable',
        'error.title.request': 'Could not start the restart',
        'error.title.timeout': 'Restart timed out',
        'error.title.failed': 'Restart did not finish',
        'error.title.lost': 'Restart state was lost',
        'error.unsupported': 'This window does not support automatic restart. Use the Windows desktop app of DeepSeek Harness.',
        'error.request': 'The restart request could not be sent. You can keep using this window and try again later.',
        'error.timeout': 'Timed out waiting for the new window. You can keep using this window; close this notice and try again.',
        'error.failed': 'DeepSeek Harness did not finish restarting. You can keep using this window; close this notice and try again.',
        'error.lost': 'The restart state was lost. Close this notice and try again.',
        'error.close': 'Close',
      },
    }

    const ERROR_COPY = {
      'error.unsupported': { title: 'error.title.unsupported', body: 'error.unsupported' },
      'error.request': { title: 'error.title.request', body: 'error.request' },
      'error.timeout': { title: 'error.title.timeout', body: 'error.timeout' },
      'error.failed': { title: 'error.title.failed', body: 'error.failed' },
      'error.lost': { title: 'error.title.lost', body: 'error.lost' },
    }

    const CSS = `
      .dsh-rc-trigger {
        box-sizing: border-box;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        padding: 0;
        border: 1px solid transparent;
        border-radius: 8px;
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        cursor: pointer;
        flex: none;
        font-family: inherit;
        transition: background-color 120ms ease, color 120ms ease;
      }
      .dsh-rc-trigger:hover {
        background: var(--dsw-alias-interactive-bg-hover);
        color: var(--dsw-alias-label-primary);
      }
      .dsh-rc-trigger:active {
        background: var(--dsw-alias-interactive-bg-active);
      }
      .dsh-rc-trigger:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 2px;
      }
      .dsh-rc-modal-backdrop {
        position: fixed;
        inset: 0;
        z-index: 2147483000;
        box-sizing: border-box;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
        background: var(--dsw-alias-bg-mask-1);
        pointer-events: auto;
      }
      .dsh-rc-modal {
        box-sizing: border-box;
        width: min(408px, 100%);
        max-height: calc(100vh - 40px);
        overflow: auto;
        padding: 22px 22px 18px;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 16px;
        background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-primary);
        box-shadow: 0 18px 48px color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent);
        outline: none;
        font-family: inherit;
        animation: dsh-rc-pop 140ms ease-out;
      }
      .dsh-rc-modal-head {
        display: flex;
        align-items: center;
        gap: 10px;
      }
      .dsh-rc-modal-icon {
        box-sizing: border-box;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 34px;
        height: 34px;
        flex: none;
        border-radius: 11px;
        color: var(--dsw-alias-brand-primary);
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
      }
      .dsh-rc-modal-icon-error {
        color: var(--dsw-alias-state-error-primary);
        background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
      }
      .dsh-rc-modal-title {
        margin: 0;
        min-width: 0;
        font-size: 16px;
        font-weight: 600;
        line-height: 1.35;
        color: var(--dsw-alias-label-primary);
      }
      .dsh-rc-modal-body {
        margin: 12px 0 0;
        font-size: 13px;
        line-height: 1.65;
        color: var(--dsw-alias-label-secondary);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      .dsh-rc-modal-detail {
        margin-top: 10px;
        padding: 8px 10px;
        max-height: 108px;
        overflow: auto;
        border-radius: 8px;
        background: var(--dsw-alias-bg-layer-2);
        color: var(--dsw-alias-label-tertiary);
        font-size: 12px;
        line-height: 1.5;
        overflow-wrap: anywhere;
      }
      .dsh-rc-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        margin-top: 20px;
      }
      .dsh-rc-btn {
        box-sizing: border-box;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        height: 34px;
        padding: 0 14px;
        border-radius: 9px;
        font-family: inherit;
        font-size: 13px;
        font-weight: 500;
        line-height: 1;
        cursor: pointer;
        transition: background-color 120ms ease, opacity 120ms ease;
      }
      .dsh-rc-btn:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 2px;
      }
      .dsh-rc-btn:disabled {
        opacity: 0.55;
        cursor: default;
      }
      .dsh-rc-btn-secondary {
        border: 1px solid var(--dsw-alias-border-l2);
        background: transparent;
        color: var(--dsw-alias-label-primary);
      }
      .dsh-rc-btn-secondary:hover:not(:disabled) {
        background: var(--dsw-alias-interactive-bg-hover);
      }
      .dsh-rc-btn-primary {
        border: 1px solid transparent;
        background: var(--dsw-alias-button-primary-fill);
        color: var(--dsw-alias-label-primary-inverted);
      }
      .dsh-rc-btn-primary:hover:not(:disabled) {
        background: var(--dsw-alias-button-primary-hover);
      }
      .dsh-rc-toast {
        position: fixed;
        top: 16px;
        left: 50%;
        z-index: 2147483001;
        box-sizing: border-box;
        display: flex;
        align-items: flex-start;
        gap: 10px;
        width: max-content;
        max-width: min(440px, calc(100vw - 32px));
        padding: 12px 12px 12px 14px;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-primary);
        box-shadow: 0 12px 32px color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent);
        pointer-events: auto;
        font-family: inherit;
        transform: translateX(-50%);
        animation: dsh-rc-toast-in 180ms ease-out;
      }
      .dsh-rc-toast-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 22px;
        height: 22px;
        flex: none;
        margin-top: 1px;
      }
      .dsh-rc-toast-success .dsh-rc-toast-icon {
        color: var(--dsw-alias-state-success-primary);
      }
      .dsh-rc-toast-failure .dsh-rc-toast-icon {
        color: var(--dsw-alias-state-error-primary);
      }
      .dsh-rc-toast-copy {
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      .dsh-rc-toast-title {
        font-size: 13.5px;
        font-weight: 600;
        line-height: 1.4;
        color: var(--dsw-alias-label-primary);
      }
      .dsh-rc-toast-body {
        font-size: 12.5px;
        line-height: 1.5;
        color: var(--dsw-alias-label-secondary);
        overflow-wrap: anywhere;
      }
      .dsh-rc-toast-detail {
        margin-top: 2px;
        max-height: 54px;
        overflow: auto;
        font-size: 11.5px;
        line-height: 1.45;
        color: var(--dsw-alias-label-tertiary);
        overflow-wrap: anywhere;
      }
      .dsh-rc-icon-button {
        box-sizing: border-box;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 24px;
        flex: none;
        padding: 0;
        border: none;
        border-radius: 6px;
        background: transparent;
        color: var(--dsw-alias-label-tertiary);
        cursor: pointer;
        font-family: inherit;
      }
      .dsh-rc-icon-button:hover {
        background: var(--dsw-alias-interactive-bg-hover);
        color: var(--dsw-alias-label-primary);
      }
      .dsh-rc-icon-button:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 2px;
      }
      .dsh-rc-spinner {
        box-sizing: border-box;
        display: inline-block;
        width: 16px;
        height: 16px;
        flex: none;
        border: 2px solid currentColor;
        border-top-color: transparent;
        border-radius: 50%;
        animation: dsh-rc-spin 800ms linear infinite;
      }
      @keyframes dsh-rc-spin {
        to { transform: rotate(360deg); }
      }
      @keyframes dsh-rc-pop {
        from { opacity: 0; transform: translateY(4px) scale(0.985); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      @keyframes dsh-rc-toast-in {
        from { opacity: 0; transform: translate(-50%, -6px); }
        to { opacity: 1; transform: translate(-50%, 0); }
      }
      @media (prefers-reduced-motion: reduce) {
        .dsh-rc-modal, .dsh-rc-toast { animation: none; }
        .dsh-rc-spinner { animation-duration: 1600ms; }
      }
    `

    function getActiveLocale(locale) {
      try {
        const snapshot = locale?.getSnapshot?.()
        if (snapshot && typeof snapshot.active === 'string') return snapshot.active
        const legacy = locale?.getLocale?.()
        if (legacy && typeof legacy.active === 'string') return legacy.active
      } catch {
        // Fall through to the default locale.
      }
      return 'zh'
    }

    function makeT(locale) {
      const zh = String(getActiveLocale(locale)).toLowerCase().startsWith('zh')
      return (key) => (zh ? TEXT.zh : TEXT.en)[key] ?? TEXT.en[key] ?? key
    }

    function useTranslator(locale) {
      const subscribe = useCallback((callback) => {
        try {
          return locale?.subscribe?.(callback) || (() => {})
        } catch {
          return () => {}
        }
      }, [locale])
      const getSnapshot = useCallback(() => getActiveLocale(locale), [locale])
      const active = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      const zh = String(active || '').toLowerCase().startsWith('zh')
      return useCallback((key) => (zh ? TEXT.zh : TEXT.en)[key] ?? TEXT.en[key] ?? key, [zh])
    }

    function createStore() {
      let snapshot = {
        ready: false,
        supported: true,
        phase: 'idle',
        error: '',
        errorKey: null,
        recordId: null,
        toast: null,
      }
      const listeners = new Set()
      return {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        set(patch) {
          snapshot = { ...snapshot, ...(typeof patch === 'function' ? patch(snapshot) : patch) }
          for (const listener of [...listeners]) {
            try {
              listener()
            } catch {
              // One broken subscriber must not block the others.
            }
          }
        },
      }
    }

    function createController(store) {
      let disposed = false
      let started = false
      let pollSerial = 0
      let pollTimer = null
      let toastTimer = null
      let toastSequence = 0

      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

      async function apiFetch(route, { method = 'GET', body } = {}) {
        const headers = { 'x-dsh-restart-center': '1' }
        if (body !== undefined) headers['content-type'] = 'application/json'
        const response = await fetch(route, {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        })
        let data = null
        try {
          data = await response.json()
        } catch {
          data = null
        }
        if (!response.ok || !data || data.ok !== true) {
          const error = new Error(data?.message || `HTTP ${response.status}`)
          error.status = response.status
          error.code = data?.code
          error.state = data?.state
          throw error
        }
        return data
      }

      function dismissToast() {
        clearTimeout(toastTimer)
        toastTimer = null
        store.set({ toast: null })
      }

      function showToast(toast, durationMs) {
        if (disposed) return
        toastSequence += 1
        const next = { ...toast, id: toastSequence }
        store.set({ toast: next })
        clearTimeout(toastTimer)
        toastTimer = null
        if (Number.isFinite(durationMs) && durationMs > 0) {
          toastTimer = setTimeout(() => {
            if (!disposed && store.getSnapshot().toast?.id === next.id) {
              toastTimer = null
              store.set({ toast: null })
            }
          }, durationMs)
        }
      }

      function ack(recordId) {
        if (disposed || !recordId) return
        const once = () => apiFetch(ROUTES.ack, { method: 'POST', body: { recordId } })
        once().catch(() => {
          if (disposed) return
          setTimeout(() => {
            if (!disposed) once().catch(() => {})
          }, 1500)
        })
      }

      function stopPolling() {
        pollSerial += 1
        clearTimeout(pollTimer)
        pollTimer = null
      }

      function handlePollStatus(status, recordId) {
        if (!status?.supported) {
          stopPolling()
          store.set({ phase: 'error', errorKey: 'error.unsupported', error: '', recordId: null })
          return true
        }
        const state = status.state || {}
        if (state.id !== recordId) {
          stopPolling()
          store.set({ phase: 'error', errorKey: 'error.lost', error: '', recordId: null })
          return true
        }
        if (state.status === 'booted') {
          if (!state.notifiedAt) {
            showToast({
              kind: 'success',
              titleKey: 'success.title',
              bodyKey: 'success.body',
              recordId: state.id,
            }, SUCCESS_TOAST_MS)
            ack(state.id)
          }
          stopPolling()
          store.set({ phase: 'idle', error: '', errorKey: null, recordId: null })
          return true
        }
        if (state.status === 'failed') {
          stopPolling()
          store.set({
            phase: 'error',
            errorKey: 'error.failed',
            error: state.error || '',
            recordId: null,
          })
          ack(state.id)
          return true
        }
        return false
      }

      function startPolling(recordId) {
        stopPolling()
        const serial = ++pollSerial
        const startedAt = Date.now()
        const tick = async () => {
          if (disposed || serial !== pollSerial) return
          try {
            const status = await apiFetch(`${ROUTES.status}?t=${Date.now()}`)
            if (disposed || serial !== pollSerial) return
            if (handlePollStatus(status, recordId)) return
          } catch {
            // The old web server may be shutting down; keep waiting for the
            // window to close or for the timeout below.
          }
          if (disposed || serial !== pollSerial) return
          if (Date.now() - startedAt >= POLL_TIMEOUT_MS) {
            stopPolling()
            store.set({ phase: 'error', errorKey: 'error.timeout', error: '', recordId: null })
            return
          }
          pollTimer = setTimeout(tick, POLL_INTERVAL_MS)
        }
        void tick()
      }

      function handleInitialStatus(status) {
        if (!status?.supported) {
          store.set({ ready: true, supported: false })
          return
        }
        store.set({ ready: true, supported: true })
        const state = status.state || {}
        if (state.status === 'booted' && state.id && !state.notifiedAt) {
          showToast({
            kind: 'success',
            titleKey: 'success.title',
            bodyKey: 'success.body',
            recordId: state.id,
          }, SUCCESS_TOAST_MS)
          ack(state.id)
          return
        }
        if (state.status === 'failed' && state.id && !state.failureNotifiedAt) {
          showToast({
            kind: 'failure',
            titleKey: 'failureNotice.title',
            bodyKey: 'failureNotice.body',
            detail: state.error || '',
            recordId: state.id,
          }, FAILURE_TOAST_MS)
          ack(state.id)
          return
        }
        if (state.status === 'requested' && state.id && state.oldHostPid === status.currentHostPid) {
          store.set({ phase: 'restarting', recordId: state.id })
          startPolling(state.id)
        }
      }

      async function initialize() {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (disposed) return
          try {
            const status = await apiFetch(`${ROUTES.status}?t=${Date.now()}`)
            if (!disposed) handleInitialStatus(status)
            return
          } catch {
            if (attempt < 2) await sleep(1200)
          }
        }
        if (!disposed) store.set({ ready: true, supported: false })
      }

      function start() {
        if (started || disposed) return
        started = true
        void initialize()
      }

      function openConfirm() {
        if (disposed) return
        const snapshot = store.getSnapshot()
        if (!snapshot.ready || !snapshot.supported) return
        if (snapshot.phase !== 'idle') return
        store.set({ phase: 'confirm', error: '', errorKey: null, recordId: null })
      }

      function cancelConfirm() {
        if (disposed) return
        if (store.getSnapshot().phase !== 'confirm') return
        store.set({ phase: 'idle', error: '', errorKey: null, recordId: null })
      }

      function closeError() {
        if (disposed) return
        if (store.getSnapshot().phase !== 'error') return
        store.set({ phase: 'idle', error: '', errorKey: null, recordId: null })
      }

      async function confirmRestart() {
        if (disposed) return
        if (store.getSnapshot().phase !== 'confirm') return
        store.set({ phase: 'requesting', error: '', errorKey: null })
        try {
          const data = await apiFetch(ROUTES.request, { method: 'POST', body: { confirm: true } })
          if (disposed) return
          const recordId = data.recordId || data.state?.id
          if (!recordId) throw new Error('服务器没有返回重启记录编号')
          store.set({ phase: 'restarting', recordId })
          startPolling(recordId)
        } catch (error) {
          if (disposed) return
          try {
            const status = await apiFetch(`${ROUTES.status}?t=${Date.now()}`)
            if (disposed) return
            const state = status.state || {}
            if (status.supported && state.status === 'requested' && state.oldHostPid === status.currentHostPid) {
              store.set({ phase: 'restarting', recordId: state.id, error: '', errorKey: null })
              startPolling(state.id)
              return
            }
          } catch {
            // Fall through to the error notice below.
          }
          if (disposed) return
          if (error?.code === 'unsupported') {
            store.set({
              phase: 'error',
              errorKey: 'error.unsupported',
              error: error?.message || '',
              recordId: null,
            })
          } else {
            store.set({
              phase: 'error',
              errorKey: 'error.request',
              error: error?.message || '',
              recordId: null,
            })
          }
        }
      }

      function dispose() {
        disposed = true
        stopPolling()
        clearTimeout(toastTimer)
        toastTimer = null
      }

      return {
        start,
        openConfirm,
        cancelConfirm,
        closeError,
        confirmRestart,
        dismissToast,
        dispose,
      }
    }

    function IconRestart({ size = 16 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M20.5 12a8.5 8.5 0 1 1-2.49-6.01' }),
      h('path', { d: 'M20.5 3.5v6.2h-6.2' }))
    }

    function IconCheck({ size = 16 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.9,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('circle', { cx: 12, cy: 12, r: 9 }),
      h('path', { d: 'M8 12.2l2.8 2.8L16.2 9.4' }))
    }

    function IconAlert({ size = 16 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M12 3.5L21.5 20h-19L12 3.5z' }),
      h('path', { d: 'M12 9.5v4.4' }),
      h('path', { d: 'M12 16.7v.1' }))
    }

    function IconClose({ size = 14 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.9,
        strokeLinecap: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M6 6l12 12' }),
      h('path', { d: 'M18 6L6 18' }))
    }

    function Trigger({ controller, store, locale }) {
      const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
      const t = useTranslator(locale)
      if (!snapshot.ready || !snapshot.supported) return null
      return h('button', {
        type: 'button',
        className: 'dsh-rc-trigger',
        title: t('trigger.label'),
        'aria-label': t('trigger.label'),
        'aria-haspopup': 'dialog',
        'data-dsh-restart-center': 'trigger',
        onClick: () => controller.openConfirm(),
      }, h(IconRestart, { size: 17 }))
    }

    function renderToast(toast, t, controller) {
      const success = toast.kind === 'success'
      return h('div', {
        className: `dsh-rc-toast ${success ? 'dsh-rc-toast-success' : 'dsh-rc-toast-failure'}`,
        role: success ? 'status' : 'alert',
        'aria-live': success ? 'polite' : 'assertive',
        'data-dsh-restart-center': 'toast',
        'data-kind': toast.kind,
      },
      h('div', { className: 'dsh-rc-toast-icon', 'aria-hidden': 'true' },
        success ? h(IconCheck, { size: 19 }) : h(IconAlert, { size: 19 })),
      h('div', { className: 'dsh-rc-toast-copy' },
        h('div', { className: 'dsh-rc-toast-title' }, t(toast.titleKey)),
        h('div', { className: 'dsh-rc-toast-body' }, t(toast.bodyKey)),
        toast.detail ? h('div', { className: 'dsh-rc-toast-detail' }, toast.detail) : null),
      h('button', {
        type: 'button',
        className: 'dsh-rc-icon-button',
        title: t('toast.dismiss'),
        'aria-label': t('toast.dismiss'),
        'data-dsh-restart-center': 'toast-close',
        onClick: () => controller.dismissToast(),
      }, h(IconClose, { size: 14 })))
    }

    function renderDialog({
      target,
      tone,
      busy,
      title,
      body,
      detail,
      actions,
      dialogRef,
      onBackdrop,
    }) {
      return h('div', {
        className: 'dsh-rc-modal-backdrop',
        'data-dsh-restart-center': 'backdrop',
        onMouseDown: (event) => {
          if (event.target === event.currentTarget) onBackdrop?.()
        },
      },
      h('div', {
        className: `dsh-rc-modal${tone === 'error' ? ' dsh-rc-modal-tone-error' : ''}`,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'dsh-rc-title',
        'aria-describedby': 'dsh-rc-body',
        'aria-busy': busy ? 'true' : undefined,
        tabIndex: -1,
        ref: dialogRef,
        'data-dsh-restart-center': target,
      },
      h('div', { className: 'dsh-rc-modal-head' },
        h('span', {
          className: `dsh-rc-modal-icon${tone === 'error' ? ' dsh-rc-modal-icon-error' : ''}`,
          'aria-hidden': 'true',
        }, tone === 'error'
          ? h(IconAlert, { size: 19 })
          : (busy ? h('span', { className: 'dsh-rc-spinner' }) : h(IconRestart, { size: 19 }))),
        h('h2', { className: 'dsh-rc-modal-title', id: 'dsh-rc-title' }, title)),
      h('p', { className: 'dsh-rc-modal-body', id: 'dsh-rc-body' }, body),
      detail ? h('div', { className: 'dsh-rc-modal-detail' }, detail) : null,
      actions ? h('div', { className: 'dsh-rc-actions' }, actions) : null))
    }

    function Overlay({ controller, store, locale }) {
      const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
      const t = useTranslator(locale)
      const dialogRef = useRef(null)
      const cancelRef = useRef(null)
      const closeRef = useRef(null)
      const previousFocus = useRef(null)
      const wasOpen = useRef(false)
      const phase = snapshot.phase
      const modalOpen = phase === 'confirm' || phase === 'requesting' || phase === 'restarting' || phase === 'error'

      useEffect(() => {
        controller.start()
      }, [controller])

      useEffect(() => {
        if (modalOpen && !wasOpen.current) {
          wasOpen.current = true
          previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
        } else if (!modalOpen && wasOpen.current) {
          wasOpen.current = false
          const previous = previousFocus.current
          previousFocus.current = null
          if (previous && previous.isConnected) {
            requestAnimationFrame(() => {
              try {
                previous.focus()
              } catch {
                // The previous control may have been removed.
              }
            })
          }
        }

        if (phase === 'confirm') {
          requestAnimationFrame(() => cancelRef.current?.focus())
        } else if (phase === 'error') {
          requestAnimationFrame(() => closeRef.current?.focus())
        } else if (phase === 'requesting' || phase === 'restarting') {
          requestAnimationFrame(() => dialogRef.current?.focus?.())
        }
      }, [phase, modalOpen])

      useEffect(() => {
        if (!modalOpen) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            if (phase === 'confirm') {
              event.preventDefault()
              event.stopPropagation()
              controller.cancelConfirm()
            } else if (phase === 'error') {
              event.preventDefault()
              event.stopPropagation()
              controller.closeError()
            }
            return
          }
          if (event.key !== 'Tab') return
          const root = dialogRef.current
          if (!root) return
          const focusables = Array.from(root.querySelectorAll(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          )).filter((element) => element.getClientRects().length > 0)
          if (focusables.length === 0) {
            event.preventDefault()
            root.focus()
            return
          }
          const first = focusables[0]
          const last = focusables[focusables.length - 1]
          const active = document.activeElement
          if (event.shiftKey) {
            if (active === first || !root.contains(active)) {
              event.preventDefault()
              last.focus()
            }
          } else if (active === last || !root.contains(active)) {
            event.preventDefault()
            first.focus()
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [modalOpen, phase, controller])

      let modal = null
      if (phase === 'confirm' || phase === 'requesting') {
        const busy = phase === 'requesting'
        modal = renderDialog({
          target: 'confirm-dialog',
          tone: 'info',
          busy,
          title: t('confirm.title'),
          body: t('confirm.body'),
          dialogRef,
          onBackdrop: () => {
            if (!busy) controller.cancelConfirm()
          },
          actions: h(React.Fragment, null,
            h('button', {
              ref: cancelRef,
              type: 'button',
              className: 'dsh-rc-btn dsh-rc-btn-secondary',
              disabled: busy,
              'data-dsh-restart-center': 'cancel',
              onClick: () => controller.cancelConfirm(),
            }, t('confirm.cancel')),
            h('button', {
              type: 'button',
              className: 'dsh-rc-btn dsh-rc-btn-primary',
              disabled: busy,
              'data-dsh-restart-center': 'confirm',
              onClick: () => void controller.confirmRestart(),
            }, busy ? t('confirm.restarting') : t('confirm.restart'))),
        })
      } else if (phase === 'restarting') {
        modal = renderDialog({
          target: 'restarting-overlay',
          tone: 'info',
          busy: true,
          title: t('restarting.title'),
          body: t('restarting.body'),
          dialogRef,
        })
      } else if (phase === 'error') {
        const copy = ERROR_COPY[snapshot.errorKey] || { title: 'error.title', body: 'error.request' }
        modal = renderDialog({
          target: 'error-dialog',
          tone: 'error',
          title: t(copy.title),
          body: t(copy.body),
          detail: snapshot.error || '',
          dialogRef,
          onBackdrop: () => controller.closeError(),
          actions: h('button', {
            ref: closeRef,
            type: 'button',
            className: 'dsh-rc-btn dsh-rc-btn-primary',
            'data-dsh-restart-center': 'error-close',
            onClick: () => controller.closeError(),
          }, t('error.close')),
        })
      }

      return h(React.Fragment, null,
        h('style', {
          'data-dsh-restart-center': 'styles',
          dangerouslySetInnerHTML: { __html: CSS },
        }),
        snapshot.toast ? renderToast(snapshot.toast, t, controller) : null,
        modal)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.locale || ctx.get?.('locale')
        const store = createStore()
        const controller = createController(store)
        const label = () => makeT(locale)('trigger.label')

        const disposers = []
        try {
          disposers.push(ctx.slots.inject('sidebar.footer.action', () =>
            ctx.slots.register({
              name: 'sidebar.footer.action',
              id: 'restart-center',
              order: 10,
              label,
            }, () => h(Trigger, { controller, store, locale }))))
          disposers.push(ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register({
              name: 'shell.overlay',
              id: 'restart-center-overlay',
              order: 110,
            }, () => h(Overlay, { controller, store, locale }))))
        } catch (error) {
          controller.dispose()
          for (const dispose of disposers) {
            try {
              dispose?.()
            } catch {
              // Best effort while unwinding a failed mount.
            }
          }
          throw error
        }

        ctx.effect(() => () => {
          controller.dispose()
          for (const dispose of disposers) {
            try {
              dispose?.()
            } catch {
              // One failed disposal must not keep the other slot alive.
            }
          }
        })
      },
    }
  },
})
