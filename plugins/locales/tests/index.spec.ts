import { App } from 'koishi'
import { Console, Entry } from '@koishijs/console'
import * as locales from '@koishijs/plugin-locales'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface MockAuth {
  authority: number
  expiredAt: number
}

interface SentMessage {
  type: string
  body: any
}

class FakeWebSocket {
  private listeners: Record<string, Set<(event: any) => void>> = Object.create(null)
  private waiters: ((msg: SentMessage) => boolean)[] = []
  public messages: SentMessage[] = []

  addEventListener(type: string, listener: (event: any) => void) {
    const set = this.listeners[type] ??= new Set()
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: any) => void) {
    this.listeners[type]?.delete(listener)
  }

  send(raw: string) {
    const msg = JSON.parse(raw) as SentMessage
    this.messages.push(msg)
    this.waiters = this.waiters.filter((fn) => !fn(msg))
  }

  emit(type: string, event: any) {
    for (const listener of this.listeners[type] ?? []) {
      listener(event)
    }
  }

  close() {
    this.emit('close', {})
  }

  waitFor(predicate: (msg: SentMessage) => boolean, timeoutMs = 2000): Promise<SentMessage> {
    const existing = this.messages.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((fn) => fn !== check)
        reject(new Error('Timed out waiting for websocket message'))
      }, timeoutMs)
      const check = (msg: SentMessage) => {
        if (!predicate(msg)) return false
        clearTimeout(timer)
        resolve(msg)
        return true
      }
      this.waiters.push(check)
    })
  }

  waitForData(key: string) {
    return this.waitFor((msg) => msg.type === 'data' && msg.body?.key === key)
      .then((msg) => msg.body.value)
  }

  async call(type: string, ...args: any[]): Promise<{ id: string; value?: any; error?: any }> {
    const id = Math.random().toString(36).slice(2, 10)
    const pending = this.waitFor((msg) => msg.type === 'response' && msg.body?.id === id)
    this.emit('message', { data: JSON.stringify({ id, type, args }) })
    const msg = await pending
    return msg.body
  }
}

class MockConsole extends Console {
  constructor(ctx: App) {
    super(ctx)
  }

  protected resolveEntry(_files: Entry.Files, _key: string): string[] {
    return []
  }

  async connect(socket: FakeWebSocket, auth?: MockAuth) {
    const existing = new Set(Object.keys(this.clients))
    this.accept(socket as any)
    const client = Object.values(this.clients).find((c) => !existing.has(c.id))
    assert.ok(client, 'expected console client to be registered')
    if (auth) {
      await socket.waitForData('locales')
      await new Promise((resolve) => setTimeout(resolve, 0))
      Object.assign(client, { auth })
      socket.messages.length = 0
      client.refresh()
    }
    return client
  }
}

async function exists(path: string) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

describe('@koishijs/plugin-locales', () => {
  let baseDir: string
  let app: App
  const sockets: FakeWebSocket[] = []

  before(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'koishi-locales-test-'))
    app = new App()
    app.baseDir = baseDir
    app.i18n.define('en-US', { 'test.greeting': 'hello' })

    app.on('console/intercept', (client: any, listener) => {
      if (!listener.authority) return false
      if (!client.auth) return true
      if (client.auth.expiredAt <= Date.now()) return true
      if (client.auth.authority < listener.authority) return true
      return false
    })

    app.plugin(MockConsole)
    app.plugin(locales)
    await app.start()
  })

  afterEach(() => {
    while (sockets.length) {
      sockets.pop()!.close()
    }
  })

  after(async () => {
    await app?.stop()
    if (baseDir) {
      await rm(baseDir, { recursive: true, force: true })
    }
  })

  async function connectClient(auth?: MockAuth) {
    const socket = new FakeWebSocket()
    sockets.push(socket)
    const mockConsole = app.console as MockConsole
    await mockConsole.connect(socket, auth)
    return socket
  }

  it('registers read DataService and write RPC with authority 4 and no leaking entry data', () => {
    assert.equal(app.console.listeners['l10n']?.authority, 4)
    const service = app.get('console.services.locales')
    assert.ok(service, 'expected console.services.locales to be registered')
    assert.equal(service.options.authority, 4)

    for (const entry of Object.values(app.console.entries)) {
      assert.equal(entry.data, undefined)
    }
  })

  it('blocks unauthenticated clients from reading or writing locales', async () => {
    const socket = await connectClient()

    const localesData = await socket.waitForData('locales')
    assert.equal(localesData, null)

    const entryData = await socket.waitForData('entry')
    assert.equal(JSON.stringify(entryData).includes('test.greeting'), false)

    const res = await socket.call('l10n', { 'zh-CN': { 'test.greeting': '你好' } })
    assert.equal(res.error, 'unauthorized')
    assert.equal(app.i18n._data['$zh-CN'], undefined)
    assert.equal(await exists(join(baseDir, 'data/locales/zh-CN.yml')), false)
  })

  it('blocks clients with authority < 4 from reading or writing locales', async () => {
    const socket = await connectClient({ authority: 3, expiredAt: Date.now() + 60_000 })

    const localesData = await socket.waitForData('locales')
    assert.equal(localesData, null)

    const res = await socket.call('l10n', { 'zh-CN': { 'test.greeting': '你好' } })
    assert.equal(res.error, 'unauthorized')
    assert.equal(app.i18n._data['$zh-CN'], undefined)
    assert.equal(await exists(join(baseDir, 'data/locales/zh-CN.yml')), false)
  })

  it('blocks clients with expired tokens from reading or writing locales', async () => {
    const socket = await connectClient({ authority: 4, expiredAt: Date.now() - 1000 })

    const localesData = await socket.waitForData('locales')
    assert.equal(localesData, null)

    const res = await socket.call('l10n', { 'zh-CN': { 'test.greeting': '你好' } })
    assert.equal(res.error, 'unauthorized')
    assert.equal(app.i18n._data['$zh-CN'], undefined)
    assert.equal(await exists(join(baseDir, 'data/locales/zh-CN.yml')), false)
  })

  it('allows clients with authority 4 to read and update locales', async () => {
    const socket = await connectClient({ authority: 4, expiredAt: Date.now() + 60_000 })

    const localesData = await socket.waitForData('locales')
    assert.deepEqual(localesData, app.i18n._data)
    assert.equal(localesData['en-US']['test.greeting'], 'hello')

    const res = await socket.call('l10n', { 'zh-CN': { 'test.hello': '你好' } })
    assert.equal(res.error, undefined)
    assert.deepEqual(app.i18n._data['$zh-CN'], { 'test.hello': '你好' })

    const content = await readFile(join(baseDir, 'data/locales/zh-CN.yml'), 'utf8')
    assert.match(content, /test\.hello: 你好/)
  })

  it('rejects path traversal and invalid payloads even when authorized', async () => {
    const socket = await connectClient({ authority: 4, expiredAt: Date.now() + 60_000 })
    await socket.waitForData('locales')

    const invalidLocales = ['../../evil', 'sub/zh-CN', 'sub\\zh-CN', '..', '.', '', '__proto__']
    for (const locale of invalidLocales) {
      const payload = Object.defineProperty({}, locale, {
        value: { 'test.pwn': 'evil' },
        enumerable: true,
        configurable: true,
      })
      const res = await socket.call('l10n', payload)
      assert.ok(res.error, `expected error for invalid locale: ${JSON.stringify(locale)}`)
      assert.equal(app.i18n._data['$' + locale], undefined)
    }

    assert.equal(await exists(join(baseDir, 'evil.yml')), false)

    for (const invalidPayload of [null, ['zh-CN'], 'zh-CN']) {
      const res = await socket.call('l10n', invalidPayload)
      assert.ok(res.error, 'expected error for non-object l10n payload')
    }
  })

  it('supports running without console service and loads existing locale files', async () => {
    const nonConsoleDir = await mkdtemp(join(tmpdir(), 'koishi-locales-noconsole-'))
    const nonConsoleApp = new App()
    nonConsoleApp.baseDir = nonConsoleDir
    try {
      await mkdir(join(nonConsoleDir, 'data/locales'), { recursive: true })
      await writeFile(join(nonConsoleDir, 'data/locales/zh-CN.yml'), 'test.offline: 离线\n')
      nonConsoleApp.plugin(locales)
      await nonConsoleApp.start()
      assert.deepEqual(nonConsoleApp.i18n._data['$zh-CN'], { 'test.offline': '离线' })
    } finally {
      await nonConsoleApp.stop()
      await rm(nonConsoleDir, { recursive: true, force: true })
    }
  })
})
