/** Built preloads must execute with only Electron's sandbox-supported require. */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const preload = (name: string): string => fileURLToPath(new URL(`../lib/${name}.cjs`, import.meta.url))

/** Minimal DOM element for preload helpers that build their UI while the document is still loading. */
function fakeElement(tagName: string): Record<string, unknown> {
  const attributes = new Map<string, string>()
  const element: Record<string, unknown> = {
    tagName: tagName.toUpperCase(),
    id: '',
    type: '',
    hidden: false,
    title: '',
    textContent: '',
    innerHTML: '',
    className: '',
    isConnected: false,
    dataset: {},
    style: {
      setProperty: (): void => {},
      removeProperty: (): void => {},
    },
    classList: { add: (): void => {}, remove: (): void => {}, toggle: (): void => {}, contains: (): boolean => false },
    children: [] as Array<Record<string, unknown>>,
    setAttribute: (name: string, value: string): void => { attributes.set(name, value) },
    getAttribute: (name: string): string | null => attributes.get(name) ?? null,
    removeAttribute: (name: string): void => { attributes.delete(name) },
    hasAttribute: (name: string): boolean => attributes.has(name),
    append: (...nodes: Array<Record<string, unknown>>): void => {
      for (const node of nodes) {
        if (node !== null && typeof node === 'object') {
          node.isConnected = true
          ;(element.children as Array<Record<string, unknown>>).push(node)
        }
      }
    },
    prepend: (...nodes: Array<Record<string, unknown>>): void => {
      (element.children as Array<Record<string, unknown>>).unshift(...nodes)
    },
    remove: (): void => {},
    addEventListener: (): void => {},
    removeEventListener: (): void => {},
    dispatchEvent: (): boolean => true,
    focus: (): void => {},
    blur: (): void => {},
    querySelector: (): null => null,
    querySelectorAll: (): Array<Record<string, unknown>> => [],
    matches: (): boolean => false,
    closest: (): null => null,
    getBoundingClientRect: (): Record<string, number> => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  }
  return element
}

/**
 * Browser globals a sandboxed Electron preload sees. A preload runs while the
 * document is still loading, so the theme preload defers its first read to
 * `DOMContentLoaded` and observes later `html[data-ds-theme-source]` changes.
 * The document root, body and head are small DOM stubs so the client-mode pill
 * and update notice can build their hidden docks at preload time.
 * @returns context globals plus the root attribute transitions the Web UI performs.
 */
function browserEnvironment() {
  const observers: Array<() => void> = []
  const listeners = new Map<string, Array<() => void>>()
  const documentElement = fakeElement('html')
  const head = fakeElement('head')
  const body = fakeElement('body')
  const childrenOf = (node: Record<string, unknown>): Array<Record<string, unknown>> => [
    ...((node.children as Array<Record<string, unknown>> | undefined) ?? []),
  ]
  const findById = (node: Record<string, unknown>, id: string): Record<string, unknown> | null => {
    if (node.id === id) return node
    for (const child of childrenOf(node)) {
      const match = findById(child, id)
      if (match !== null) return match
    }
    return null
  }
  const documentListeners = new Map<string, Array<() => void>>()
  const document = {
    readyState: 'loading',
    hidden: false,
    visibilityState: 'visible',
    activeElement: null as Record<string, unknown> | null,
    documentElement,
    head,
    body,
    createElement: (tagName: string): Record<string, unknown> => fakeElement(tagName),
    getElementById: (id: string): Record<string, unknown> | null =>
      findById(documentElement, id) ?? findById(head, id) ?? findById(body, id),
    addEventListener: (type: string, listener: () => void): void => {
      documentListeners.set(type, [...documentListeners.get(type) ?? [], listener])
    },
    removeEventListener: (): void => {},
    dispatchEvent: (): boolean => true,
  }
  const window = {
    addEventListener: (type: string, listener: () => void): void => {
      listeners.set(type, [...listeners.get(type) ?? [], listener])
    },
    setInterval: (): number => 1,
    clearInterval: (): void => {},
    setTimeout: (): number => 1,
    clearTimeout: (): void => {},
  }
  class SandboxMutationObserver {
    constructor(callback: () => void) { observers.push(callback) }
    observe(): void {}
    disconnect(): void {}
  }
  const navigator = { language: 'en-US', userAgent: 'test' }
  return {
    globals: { document, window, navigator, MutationObserver: SandboxMutationObserver },
    /** Writes the theme root attribute and settles the document, as the theme bootstrap does before DOMContentLoaded. */
    loadTheme(value: string): void {
      (documentElement.setAttribute as (name: string, value: string) => void)('data-ds-theme-source', value)
      for (const listener of [...(listeners.get('DOMContentLoaded') ?? []), ...(documentListeners.get('DOMContentLoaded') ?? [])]) listener()
    },
    /** Applies a later theme preference change through the observer the preload registered. */
    changeTheme(value: string): void {
      (documentElement.setAttribute as (name: string, value: string) => void)('data-ds-theme-source', value)
      for (const observer of observers) observer()
    },
  }
}

describe.skipIf(!existsSync(preload('preload-app')))('built sandboxed Desktop preloads', () => {
  it.each(['preload-app', 'preload-welcome'])('%s loads without filesystem module access', async (name) => {
    const exposed = new Map<string, Record<string, unknown>>()
    const invoke = vi.fn<(...args: unknown[]) => Promise<unknown>>(() => Promise.resolve({ languages: ['en-US'], preference: 'zh' }))
    const send = vi.fn()
    const on = vi.fn()
    const browser = browserEnvironment()
    const electron = {
      contextBridge: { exposeInMainWorld: (key: string, value: Record<string, unknown>) => { exposed.set(key, value) } },
      ipcRenderer: { invoke, send, on, off: vi.fn() },
      sharedTexture: { subtle: { finishTransferSharedTexture: vi.fn() } },
    }
    runInNewContext(readFileSync(preload(name), 'utf8'), {
      ...browser.globals,
      require: (id: string) => {
        if (id !== 'electron') throw new Error(`sandbox cannot load ${id}`)
        return electron
      },
      process: { argv: ['electron', '--dsh-welcome-locale=en'], isMainFrame: true },
      location: new URL('dsh-app://app/'),
      navigation: new EventTarget(),
      URL,
      exports: {},
    })
    // Only the product document receives the shared textures behind dshDesktop.textures.
    expect(on.mock.calls.filter(([channel]) => channel === 'dsh-desktop:shared-texture')).toHaveLength(name === 'preload-app' ? 1 : 0)
    if (name === 'preload-app') {
      expect(Object.keys((exposed.get('dshDesktop') as { textures: object }).textures)).toEqual(['onFrame'])
      // Frame forwarding offers fullscreen to plugins through the document's Fullscreen API; Desktop exposes no window control.
      expect(exposed.get('dshDesktop')).not.toHaveProperty('window')
      const product = exposed.get('dshDesktop') as { deviceInfo(): Promise<string> }
      invoke.mockResolvedValueOnce('platform=darwin; memory_gib=32.0')
      await expect(product.deviceInfo()).resolves.toBe('platform=darwin; memory_gib=32.0')
      expect(invoke).toHaveBeenCalledWith('dsh-desktop:device-info')
      browser.loadTheme('dark')
      expect(send).toHaveBeenCalledWith('dsh-desktop:native-theme-set', 'dark')
      browser.changeTheme('light')
      expect(send).toHaveBeenCalledWith('dsh-desktop:native-theme-set', 'light')
      const bridge = exposed.get('__DSH_LOCALE__') as { read(): unknown; onChange(locale: string): void }
      bridge.read()
      expect(invoke).toHaveBeenCalledWith('dsh-desktop:locale-bootstrap')
      bridge.onChange('zh')
      expect(send).toHaveBeenCalledWith('dsh-desktop:locale-changed', 'zh')
    } else {
      expect(exposed.has('dshWelcome')).toBe(true)
      const bridge = exposed.get('dshWelcome') as { takeNotice(): Promise<unknown> }
      void bridge.takeNotice()
      expect(invoke).toHaveBeenCalledWith('dsh-welcome:take-notice')
    }
  })
})
