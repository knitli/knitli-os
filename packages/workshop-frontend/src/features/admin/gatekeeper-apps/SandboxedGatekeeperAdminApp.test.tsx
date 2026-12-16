// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RpcStub, RpcTarget, newMessagePortRpcSession, type RpcStub as RpcStubType } from 'capnweb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdminApi, AdminResourceVendor, AdminSettingsView, AuthenticatedApi } from '@gadgets/workshop-shared/api'
import { DEFAULT_VOICE_CONFIG } from '@gadgets/workshop-shared/api'
import type { GatekeeperUiFrame } from '@gadgets/workshop-shared/gatekeeper'
import SandboxedGatekeeperApp, { type AdminResourceControl } from '../../../SandboxedGatekeeperApp'

const mocks = vi.hoisted(() => {
  const listWorkspaces = vi.fn<AuthenticatedApi['listWorkspaces']>(async () => [])
  const getAdminApi = vi.fn<AuthenticatedApi['getAdminApi']>()
  const navigate = vi.fn<(options: unknown) => void>()
  return { navigate, listWorkspaces, getAdminApi, authenticatedApi: { listWorkspaces, getAdminApi } }
})
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('../../../AuthContext', () => ({ useAuthenticatedApi: () => ({ authenticatedApi: mocks.authenticatedApi }) }))
vi.mock('../../../ThemeContext', () => ({ useTheme: () => ({ resolvedThemeMode: 'light' }) }))
vi.mock('../../../ServerConfigContext', () => ({ useServerConfig: () => null }))
vi.mock('../../../errorReporting', () => ({ forwardTrustedFrameError: () => false }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PATTERN = 'https://fixture.invalid/resource/*'
interface Host extends RpcTarget {
  getResourceEnabled(pattern: string): Promise<boolean>
  setResourceEnabled(pattern: string, enabled: boolean): Promise<void>
  setPresenting(active: boolean): Promise<unknown>
}
class EmptyUi extends RpcTarget {}

function settings(enabled: boolean | undefined): AdminSettingsView {
  const resourceVendors: AdminResourceVendor[] = [{
    vendorId: 'fixed', autoProvisions: false, enabled: true, displayName: 'Fixture',
    // Keep the fixed vendor present when the exact pattern is absent, so a vendor-only check fails.
    resources: enabled === undefined ? [] : [{ urlPattern: PATTERN, title: 'Fixture', description: 'Fixture resource', enabled }],
  }]
  return { signupsEnabled: true, superAdmin: false, userSearchEnabled: false, snapshotSharingEnabled: false, adminWorkspaceAccess: { effective: 'metadata', chosen: 'metadata', max: 'metadata' }, siteName: '', instanceInstructions: '', announcement: '', banner: { text: '', color: 'info' }, accentColor: '', resourceVendors, formats: [], promptPresets: [], restrictedWebFetchHosts: [], restrictedWebFetchApprovals: false,
  adminAuditRetentionDays: { effective: 90, chosen: 90, min: 90 }, voice: DEFAULT_VOICE_CONFIG }
}

function fakeAdmin(options: {
  getSettings?: AdminApi['getSettings']
  setResourceEnabled?: AdminApi['setResourceEnabled']
} = {}): RpcStubType<AdminApi> {
  return {
    getSettings: vi.fn<AdminApi['getSettings']>(options.getSettings ?? (async () => settings(undefined))),
    setResourceEnabled: vi.fn<AdminApi['setResourceEnabled']>(options.setResourceEnabled ?? (async () => undefined)),
  } as unknown as RpcStubType<AdminApi>
}
function adminControl(admin: RpcStubType<AdminApi>, onResourcesChanged = vi.fn<() => Promise<void>>(async () => undefined)): AdminResourceControl {
  return { vendorId: 'fixed', admin, onResourcesChanged }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((nextResolve) => { resolve = nextResolve })
  return { promise, resolve }
}
async function rejectsWithin(promise: Promise<unknown>): Promise<boolean> {
  return await Promise.race([
    promise.then(() => false, () => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
  ])
}

let root: Root | undefined
let container: HTMLDivElement | undefined
let frame: GatekeeperUiFrame | undefined
const clients: RpcStubType<Host>[] = []
async function render(control?: AdminResourceControl): Promise<HTMLIFrameElement> {
  container ??= document.body.appendChild(document.createElement('div'))
  root ??= createRoot(container)
  frame ??= { iframeHtml: '<!doctype html><title>fixture</title>', ui: new RpcStub(new EmptyUi()) }
  await act(async () => {
    root!.render(<SandboxedGatekeeperApp frame={frame!} gatekeeperVendorId="fixed" path="/" title="Fixed administration" adminResourceControl={control} />)
  })
  const iframe = container.querySelector('iframe')
  if (!iframe) throw new Error('Missing iframe.')
  return iframe
}
function handshake(iframe: HTMLIFrameElement, options: { origin?: string, source?: MessageEventSource | null } = {}) {
  const { port1, port2 } = new MessageChannel()
  const host = newMessagePortRpcSession<Host>(port1)
  clients.push(host)
  window.dispatchEvent(new MessageEvent('message', {
    data: { type: 'handshake' }, origin: options.origin ?? 'null', source: options.source ?? iframe.contentWindow, ports: [port2],
  }))
  return { host, peerPort: port2 }
}
afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  for (const client of clients.splice(0)) client[Symbol.dispose]()
  ;(frame?.ui as { [Symbol.dispose]?(): void } | undefined)?.[Symbol.dispose]?.()
  container?.remove()
  root = undefined
  container = undefined
  frame = undefined
  vi.restoreAllMocks()
})

describe('Sandboxed gatekeeper admin resource control', () => {
  it('B-HOST-006 refuses missing resources before mutation and confirms an enable freshly', async () => {
    const missing = fakeAdmin({ getSettings: async () => settings(undefined) })
    const iframe = await render(adminControl(missing))
    await expect(handshake(iframe).host.setResourceEnabled(PATTERN, true)).rejects.toThrow('Resource is not available.')
    expect(missing.getSettings).toHaveBeenCalledOnce()
    expect(missing.setResourceEnabled).not.toHaveBeenCalled()
    await act(async () => root?.unmount())
    root = undefined

    let reads = 0
    const order: unknown[] = []
    const confirmed = fakeAdmin({
      getSettings: async () => { order.push('read'); return settings(reads++ > 0) },
      setResourceEnabled: async (vendorId, urlPattern, enabled) => { order.push({ set: [vendorId, urlPattern, enabled] }) },
    })
    const onResourcesChanged = vi.fn<() => Promise<void>>(async () => { order.push('parent-refresh') })
    const second = await render(adminControl(confirmed, onResourcesChanged))
    await expect(handshake(second).host.setResourceEnabled(PATTERN, true)).resolves.toBeUndefined()
    expect(order).toEqual(['read', { set: ['fixed', PATTERN, true] }, 'read', 'parent-refresh'])
    expect(onResourcesChanged).toHaveBeenCalledOnce()
    expect(confirmed.getSettings).toHaveBeenCalledTimes(2)
    expect(confirmed.setResourceEnabled).toHaveBeenCalledExactlyOnceWith('fixed', PATTERN, true)
  })

  it('B-HOST-006 keeps disable removal-only and waits for the setter', async () => {
    const pending = deferred<void>()
    const capability = fakeAdmin({ getSettings: async () => settings(undefined), setResourceEnabled: () => pending.promise })
    const onResourcesChanged = vi.fn<() => Promise<void>>(async () => undefined)
    const { host } = handshake(await render(adminControl(capability, onResourcesChanged)))
    const disable = host.setResourceEnabled(PATTERN, false)
    await vi.waitFor(() => expect(capability.setResourceEnabled).toHaveBeenCalledWith('fixed', PATTERN, false))
    expect(capability.getSettings).not.toHaveBeenCalled()
    expect(onResourcesChanged).not.toHaveBeenCalled()
    pending.resolve()
    await expect(disable).resolves.toBeUndefined()
    expect(onResourcesChanged).toHaveBeenCalledOnce()
  })

  it('B-HOST-007 gives ordinary frames no ambient admin power', async () => {
    const getSettings = vi.fn<AdminApi['getSettings']>()
    const setResourceEnabled = vi.fn<AdminApi['setResourceEnabled']>()
    const ambientAdmin = fakeAdmin({ getSettings, setResourceEnabled })
    mocks.getAdminApi.mockResolvedValue(ambientAdmin)
    const { host } = handshake(await render())
    await expect(host.getResourceEnabled(PATTERN)).rejects.toThrow('Admin resource control is not available in this frame.')
    await expect(host.setResourceEnabled(PATTERN, false)).rejects.toThrow('Admin resource control is not available in this frame.')
    expect(getSettings).not.toHaveBeenCalled()
    expect(setResourceEnabled).not.toHaveBeenCalled()
    expect(mocks.getAdminApi).not.toHaveBeenCalled()
  })

  it('B-HOST-008 preserves the session across an equivalent control rerender', async () => {
    const capability = fakeAdmin({ getSettings: async () => settings(false) })
    const onResourcesChanged = vi.fn<() => Promise<void>>(async () => undefined)
    const iframe = await render(adminControl(capability, onResourcesChanged))
    const { host } = handshake(iframe)
    await expect(host.getResourceEnabled(PATTERN)).resolves.toBe(false)
    await render(adminControl(capability, onResourcesChanged))
    await expect(host.getResourceEnabled(PATTERN)).resolves.toBe(false)
  })

  it('B-HOST-006 propagates setter failure without a confirmation read', async () => {
    const getSettings = vi.fn<AdminApi['getSettings']>(async () => settings(false))
    const setResourceEnabled = vi.fn<AdminApi['setResourceEnabled']>(async () => { throw new Error('setter failed') })
    const onResourcesChanged = vi.fn<() => Promise<void>>(async () => undefined)
    const { host } = handshake(await render(adminControl(fakeAdmin({ getSettings, setResourceEnabled }), onResourcesChanged)))
    await expect(host.setResourceEnabled(PATTERN, true)).rejects.toThrow('setter failed')
    expect(getSettings).toHaveBeenCalledOnce()
    expect(setResourceEnabled).toHaveBeenCalledExactlyOnceWith('fixed', PATTERN, true)
    expect(onResourcesChanged).not.toHaveBeenCalled()
  })

  it('B-HOST-006 rejects false or absent post-enable confirmation', async () => {
    for (const confirmation of [false, undefined]) {
      let reads = 0
      const order: string[] = []
      const getSettings = vi.fn<AdminApi['getSettings']>(async () => { order.push(reads++ === 0 ? 'pre-read' : 'confirmation'); return settings(reads === 1 ? false : confirmation) })
      const setResourceEnabled = vi.fn<AdminApi['setResourceEnabled']>(async () => { order.push('setter') })
      const onResourcesChanged = vi.fn<() => Promise<void>>(async () => { order.push('parent-refresh') })
      const { host } = handshake(await render(adminControl(fakeAdmin({ getSettings, setResourceEnabled }), onResourcesChanged)))
      await expect(host.setResourceEnabled(PATTERN, true)).rejects.toThrow('Resource availability was not confirmed.')
      expect(getSettings).toHaveBeenCalledTimes(2)
      expect(setResourceEnabled).toHaveBeenCalledExactlyOnceWith('fixed', PATTERN, true)
      expect(onResourcesChanged).toHaveBeenCalledOnce()
      expect(order).toEqual(['pre-read', 'setter', 'confirmation', 'parent-refresh'])
      await act(async () => root?.unmount())
      root = undefined
    }
  })

  it('B-HOST-013 refreshes after a committed enable whose confirmation read rejects', async () => {
    const confirmationError = new Error('confirmation read failed')
    let reads = 0
    const order: string[] = []
    const getSettings = vi.fn<AdminApi['getSettings']>(async () => {
      reads += 1
      if (reads === 2) { order.push('confirmation'); throw confirmationError }
      order.push('pre-read')
      return settings(false)
    })
    const setResourceEnabled = vi.fn<AdminApi['setResourceEnabled']>(async () => { order.push('setter') })
    const onResourcesChanged = vi.fn<() => Promise<void>>(async () => { order.push('parent-refresh') })
    const { host } = handshake(await render(adminControl(fakeAdmin({ getSettings, setResourceEnabled }), onResourcesChanged)))
    await expect(host.setResourceEnabled(PATTERN, true)).rejects.toThrow('confirmation read failed')
    expect(getSettings).toHaveBeenCalledTimes(2)
    expect(setResourceEnabled).toHaveBeenCalledExactlyOnceWith('fixed', PATTERN, true)
    expect(onResourcesChanged).toHaveBeenCalledOnce()
    expect(order).toEqual(['pre-read', 'setter', 'confirmation', 'parent-refresh'])
  })

  it('B-HOST-006 reads an absent exact resource as false', async () => {
    const getSettings = vi.fn<AdminApi['getSettings']>(async () => settings(undefined))
    const { host } = handshake(await render(adminControl(fakeAdmin({ getSettings }))))
    await expect(host.getResourceEnabled(PATTERN)).resolves.toBe(false)
    expect(getSettings).toHaveBeenCalledOnce()
  })

  it('B-HOST-006 rejects invalid request types before AdminApi', async () => {
    interface UnsafeHost extends RpcTarget { setResourceEnabled(urlPattern: unknown, enabled: unknown): Promise<void> }
    const getSettings = vi.fn<AdminApi['getSettings']>()
    const setResourceEnabled = vi.fn<AdminApi['setResourceEnabled']>()
    const { host } = handshake(await render(adminControl(fakeAdmin({ getSettings, setResourceEnabled }))))
    const unsafe = host as unknown as RpcStubType<UnsafeHost>
    await expect(unsafe.setResourceEnabled(42, true)).rejects.toThrow('Invalid resource availability request.')
    await expect(unsafe.setResourceEnabled(PATTERN, 'yes')).rejects.toThrow('Invalid resource availability request.')
    expect(getSettings).not.toHaveBeenCalled()
    expect(setResourceEnabled).not.toHaveBeenCalled()
  })

  it('B-HOST-009 bounds admin reads by the Gatekeeper-app concurrency and backlog limits', async () => {
    const pending = deferred<AdminSettingsView>()
    const getSettings = vi.fn<AdminApi['getSettings']>(() => pending.promise)
    const { host } = handshake(await render(adminControl(fakeAdmin({ getSettings }))))
    const accepted = Array.from({ length: 128 }, () => host.getResourceEnabled(PATTERN))
    await vi.waitFor(() => expect(getSettings).toHaveBeenCalledTimes(8))
    await expect(host.getResourceEnabled(PATTERN)).rejects.toThrow('Gatekeeper app has too many pending requests.')
    pending.resolve(settings(false))
    await expect(Promise.all(accepted)).resolves.toEqual(Array(128).fill(false))
    expect(getSettings).toHaveBeenCalledTimes(128)
  })

  it('B-HOST-009 bounds admin disables by the same concurrency and backlog limits', async () => {
    const pending = deferred<void>()
    const getSettings = vi.fn<AdminApi['getSettings']>()
    const setResourceEnabled = vi.fn<AdminApi['setResourceEnabled']>(() => pending.promise)
    const onResourcesChanged = vi.fn<() => Promise<void>>(async () => undefined)
    const { host } = handshake(await render(adminControl(fakeAdmin({ getSettings, setResourceEnabled }), onResourcesChanged)))
    const accepted = Array.from({ length: 128 }, () => host.setResourceEnabled(PATTERN, false))
    await vi.waitFor(() => expect(setResourceEnabled).toHaveBeenCalledTimes(8))
    await expect(host.setResourceEnabled(PATTERN, false)).rejects.toThrow('Gatekeeper app has too many pending requests.')
    pending.resolve()
    await expect(Promise.all(accepted)).resolves.toEqual(Array(128).fill(undefined))
    expect(setResourceEnabled).toHaveBeenCalledTimes(128)
    expect(getSettings).not.toHaveBeenCalled()
    expect(onResourcesChanged).toHaveBeenCalledTimes(128)
  })

  it('B-HOST-009 throttles the 601st admin call and clears its timer on host disposal', async () => {
    const getSettings = vi.fn<AdminApi['getSettings']>(async () => settings(false))
    const iframe = await render(adminControl(fakeAdmin({ getSettings })))
    const { host } = handshake(iframe)
    for (let call = 0; call < 600; call += 1) await host.getResourceEnabled(PATTERN)
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler, timeout, ...args) => realSetTimeout(handler, timeout, ...args))
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation((handle) => realClearTimeout(handle))
    void host.getResourceEnabled(PATTERN).catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await vi.waitFor(() => expect(setTimeoutSpy.mock.calls.some(([, delay]) => Number(delay) > 55_000)).toBe(true))
      timer = setTimeoutSpy.mock.results.find((_, index) => Number(setTimeoutSpy.mock.calls[index]?.[1]) > 55_000)?.value as ReturnType<typeof setTimeout> | undefined
      expect(timer).toBeDefined()
      expect(getSettings).toHaveBeenCalledTimes(600)
      await act(async () => root?.unmount())
      root = undefined
      expect(clearTimeoutSpy).toHaveBeenCalledWith(timer)
    } finally {
      if (timer !== undefined) realClearTimeout(timer)
      setTimeoutSpy.mockRestore()
      clearTimeoutSpy.mockRestore()
    }
  })

  it('B-HOST-012 does not start queued disables after host teardown', async () => {
    const pending = Array.from({ length: 8 }, () => deferred<void>())
    let index = 0
    const getSettings = vi.fn<AdminApi['getSettings']>()
    const setResourceEnabled = vi.fn<AdminApi['setResourceEnabled']>(() => index < 8 ? pending[index++].promise : Promise.resolve())
    const onResourcesChanged = vi.fn<() => Promise<void>>(async () => undefined)
    const { host } = handshake(await render(adminControl(fakeAdmin({ getSettings, setResourceEnabled }), onResourcesChanged)))
    const outcomes = Array.from({ length: 128 }, () => host.setResourceEnabled(PATTERN, false).then(() => undefined, () => undefined))
    await vi.waitFor(() => expect(setResourceEnabled).toHaveBeenCalledTimes(8))
    await expect(host.setResourceEnabled(PATTERN, false)).rejects.toThrow('Gatekeeper app has too many pending requests.')
    expect(getSettings).not.toHaveBeenCalled()
    expect(onResourcesChanged).not.toHaveBeenCalled()
    await act(async () => root?.unmount())
    root = undefined
    pending.forEach((entry) => entry.resolve())
    await Promise.all(outcomes)
    // MessagePort closure settles remote outcomes before the local target/finally chain is done.
    // Cross one task boundary so every microtask triggered by the active setter releases has run.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(setResourceEnabled).toHaveBeenCalledTimes(8)
    expect(getSettings).not.toHaveBeenCalled()
    expect(onResourcesChanged).toHaveBeenCalledTimes(8)
  })

  it('B-HOST-008 ignores wrong-source and non-null-origin handshakes', async () => {
    const iframe = await render(adminControl(fakeAdmin({ getSettings: async () => settings(false) })))
    const wrongSource = handshake(iframe, { source: window })
    wrongSource.peerPort.close()
    const wrongOrigin = handshake(iframe, { origin: 'https://evil.invalid' })
    wrongOrigin.peerPort.close()
    await expect(handshake(iframe).host.getResourceEnabled(PATTERN)).resolves.toBe(false)
  })

  it('B-HOST-008 invalidates both ports after a second valid handshake', async () => {
    const iframe = await render(adminControl(fakeAdmin({ getSettings: async () => settings(false) })))
    const first = handshake(iframe)
    await expect(first.host.getResourceEnabled(PATTERN)).resolves.toBe(false)
    const presentation = (async () => await first.host.setPresenting(true))()
    let ack: unknown
    await act(async () => { ack = await presentation })
    expect(ack).toEqual({ rect: null, willResize: false })
    expect(iframe.style.position).toBe('')
    expect(iframe.style.zIndex).toBe('')
    expect(iframe.style.width).toBe('100%')
    expect(iframe.style.height).toBe('100%')
    const second = handshake(iframe)
    expect(iframe.style.position).toBe('')
    expect(iframe.style.zIndex).toBe('')
    expect(iframe.style.width).toBe('100%')
    expect(iframe.style.height).toBe('100%')
    await expect(rejectsWithin(first.host.getResourceEnabled(PATTERN))).resolves.toBe(true)
    await expect(rejectsWithin(second.host.getResourceEnabled(PATTERN))).resolves.toBe(true)
  })

  it('B-HOST-008 unmount disposes a live session', async () => {
    const iframe = await render(adminControl(fakeAdmin({ getSettings: async () => settings(false) })))
    const { host } = handshake(iframe)
    await expect(host.getResourceEnabled(PATTERN)).resolves.toBe(false)
    await act(async () => root?.unmount())
    root = undefined
    await expect(rejectsWithin(host.getResourceEnabled(PATTERN))).resolves.toBe(true)
  })
})
