import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createPinia, disposePinia } from 'pinia'
import { dataModule, sourceLoader } from './helpers/source-module.mjs'

const storage = new Map()
globalThis.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
}
globalThis.window = new EventTarget()
const load = sourceLoader({
  '@tauri-apps/api/core': dataModule(
    'export const invoke = (...args) => globalThis.cloudInvoke(...args)'
  ),
  '@tauri-apps/api/window': dataModule(
    'export const getCurrentWindow = () => ({ label: globalThis.cloudWindow })'
  ),
  '@tauri-apps/api/event': dataModule(
    `export async function listen(event, receive) {
      const listeners = globalThis.cloudListeners
      const listener = { label: globalThis.cloudWindow, event, receive }
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    export async function emitTo(label, event, payload) {
      globalThis.cloudNotices.push({ label, payload })
      for (const listener of globalThis.cloudListeners)
        if (listener.label === label && listener.event === event)
          listener.receive({ payload })
    }`
  ),
  '@/utils/window': dataModule('export const IS_TAURI = true'),
  '@/composables/useToast': dataModule('export const toast = {warning() {}}'),
  '@/composables/useSettings': dataModule(
    'export const settingsSnapshot = () => ({rememberPasswords:globalThis.remember}); export const settingNumber = (_, fallback) => fallback'
  ),
})
const { useCloudStore } = await load('src/stores/cloud.ts')
const connections = await load('src/api/connections.ts')
const { SYNC_KEY } = await load('src/services/cloud-sync.ts')
const server = 'https://sync.example'
const key = 'miraihub.connections.v1'

/** 用内存实现原生命令边界；连接、账号状态和同步决策均执行实际前端代码。 */
function fixture(t) {
  storage.clear()
  globalThis.remember = true
  globalThis.cloudListeners = new Set()
  globalThis.cloudNotices = []
  const state = {
    account: null,
    avatars: new Map(),
    content: null,
    etag: null,
    uploads: 0,
    calls: [],
  }
  globalThis.cloudInvoke = async (command, args) => {
    state.calls.push(command)
    if (command === 'cloud_session') return state.account
    if (command === 'cloud_server_url') return args.server.replace(/\/+$/, '')
    if (command === 'cloud_login') {
      assert.equal(args.password, ' account-secret ')
      state.register = args.register
      return (state.account = {
        server: args.server,
        user: { id: args.username, username: args.username },
        expiresAt: 1e10,
      })
    }
    if (command === 'cloud_logout') {
      state.account = null
      if (state.offline) throw { kind: 'network' }
      return
    }
    assert.equal(args.userId, state.account.user.id)
    if (state.offline) throw { kind: 'network' }
    if (command === 'cloud_avatar' || command === 'cloud_save_avatar') {
      assert.equal(args.server, state.account.server)
      const owner = JSON.stringify([args.server, args.userId])
      if (state.avatarError) throw state.avatarError
      if (command === 'cloud_save_avatar') {
        state.avatars.set(owner, args.png)
        return args.png
      }
      const image = state.avatars.get(owner) ?? null
      await state.duringAvatarRead?.()
      return image
    }
    if (state.expired) {
      state.account = null
      throw { kind: 'auth' }
    }
    if (command === 'cloud_head') return state.etag
    assert.equal(args.etag, state.etag)
    if (command === 'cloud_download') {
      await state.duringDownload?.()
      return state.content
    }
    assert.equal(command, 'cloud_upload')
    if (state.race) throw { kind: 'conflict' }
    state.content = args.content
    return (state.etag = 'version-' + ++state.uploads)
  }
  // 模拟重启时 Pinia 重建，系统保护的会话和本地连接仍保留。
  state.open = (label = 'settings') => {
    globalThis.cloudWindow = label
    const pinia = createPinia()
    t.after(() => disposePinia(pinia))
    return useCloudStore(pinia)
  }
  state.store = state.open()
  state.login = (name = 'alice') =>
    state.store.login(server, name, ' account-secret ', true)
  state.changeRemote = edit => {
    const snapshot = JSON.parse(state.content)
    edit(snapshot)
    state.content = JSON.stringify(snapshot)
    state.etag += '-new'
  }
  return state
}

/** 创建不同协议共用的保存记录，测试私有字段与关联 ID 能否经过同步往返。 */
function item(id, kind, settings) {
  return {
    id,
    kind,
    settings,
    name: id,
    host: 'host.example',
    port: 22,
    username: 'dev',
    group: '',
    description: '',
    tags: [],
    tagColor: 'green',
    createdAt: 1,
    lastUsedAt: 99,
  }
}
const ssh = item('jump', 'ssh', {
  auth: { type: 'password', password: 'ssh-secret' },
  proxy: {
    kind: 'socks5',
    host: 'proxy',
    port: 1080,
    username: 'dev',
    password: 'proxy-secret',
  },
  jumpHostIds: [],
  startupCommand: '',
  timeoutSecs: 600,
  keepaliveSecs: 7200,
  terminalType: 'xterm',
})
const db = item('db', 'mysql', {
  database: 'work',
  password: 'db-secret',
  ssl: true,
  sslMode: 'require',
  readOnly: true,
  mysqlFlavor: 'tidb',
  environment: 'production',
  sshTunnel: {
    enabled: true,
    connectionId: 'jump',
    host: '',
    port: 22,
    username: '',
    auth: { type: 'agent' },
  },
})
const docker = item('container', 'docker', {
  protocol: 'unix',
  transport: 'ssh',
  endpoint: '/var/run/docker.sock',
  sshConnectionId: 'jump',
})
const local = item('shell', 'local', {
  shell: 'cmd',
  startupCommand: 'local-script',
})
const rdp = item('rdp', 'rdp', { rdpCredential: 'local-only' })
/** 写入现有版本安装的本地连接，用于验证首次同步和升级。 */
const seed = (...items) => storage.set(key, JSON.stringify(items))

test('the server is entered manually, saved before login and locked until logout', async t => {
  const state = fixture(t)
  assert.equal(state.store.server, '')
  await state.store.saveServer('  ' + server + '/  ')
  assert.equal(state.open().server, server)
  assert.equal(state.calls.includes('cloud_login'), false)
  await state.login()
  await assert.rejects(state.store.saveServer('https://other.example'))
  assert.equal(state.store.server, server)
  await state.store.logout()
  await state.store.saveServer('https://other.example')
  assert.equal(state.open().server, 'https://other.example')
})

test('avatar reads the saved server and updates open settings without copying credentials or syncing twice', async t => {
  const state = fixture(t)
  const settings = state.store
  const main = state.open('main')
  await settings.saveServer(server)
  await setImmediate()
  assert.equal(main.server, server)
  // 丢失事件时，打开头像也会从持久化值恢复。
  main.server = ''
  state.calls.length = 0
  await main.refreshSession()
  assert.equal(main.server, server)
  assert.deepEqual(state.calls, ['cloud_session'])
  seed(ssh)
  await main.login(server, 'alice', ' account-secret ', true)
  await setImmediate()
  assert.equal(settings.session.user.id, 'alice')
  assert.equal(settings.status, 'synced')
  assert.equal(settings.lastSyncedAt, main.lastSyncedAt)
  assert.equal(state.calls.filter(c => c === 'cloud_head').length, 1)
  assert.equal(state.uploads, 1)
  state.offline = true
  await assert.rejects(main.logout(), { kind: 'network' })
  await setImmediate()
  assert.equal(settings.session, null)
  assert.equal(settings.status, 'idle')
  assert.equal(settings.server, server)
  assert.deepEqual(globalThis.cloudNotices, [
    { label: 'main', payload: 'idle' },
    { label: 'settings', payload: 'synced' },
    { label: 'settings', payload: 'idle' },
  ])
  settings.$dispose()
  await setImmediate()
  assert.equal(globalThis.cloudListeners.size, 1)
})

test('opening the avatar preserves sync results and pending conflicts for the same account', async t => {
  const state = fixture(t)
  seed(ssh)
  await state.login()
  const syncedAt = state.store.lastSyncedAt
  await state.store.refreshSession()
  assert.equal(state.store.status, 'synced')
  assert.equal(state.store.lastSyncedAt, syncedAt)
  await connections.update('jump', { name: 'local' })
  state.changeRemote(snapshot => (snapshot.connections[0].name = 'remote'))
  await state.store.sync()
  const preview = state.store.conflict
  assert.ok(preview)
  state.calls.length = 0
  await state.store.refreshSession()
  assert.equal(state.store.status, 'conflict')
  assert.equal(state.store.conflict, preview)
  assert.deepEqual(state.calls, ['cloud_session'])
  state.account = null
  await state.store.refreshSession()
  assert.equal(state.store.session, null)
  assert.equal(state.store.conflict, null)
})

test('XieMemon avatar changes reach both windows without syncing connections or sharing image data in events', async t => {
  const state = fixture(t)
  const main = state.open('main')
  const owner = JSON.stringify([server, 'alice'])
  state.avatars.set(owner, 'initial')
  await state.login()
  await setImmediate()
  assert.equal(main.avatar, 'initial')
  assert.equal(state.store.avatar, 'initial')
  state.calls.length = 0
  await main.saveAvatar('new')
  await setImmediate()
  assert.equal(state.store.avatar, 'new')
  assert.equal(main.avatar, 'new')
  assert.equal(state.avatars.get(owner), 'new')
  assert.deepEqual(globalThis.cloudNotices.at(-1), {
    label: 'settings',
    payload: 'avatar',
  })
  assert.deepEqual(state.calls, ['cloud_save_avatar', 'cloud_avatar'])
  state.avatars.set(owner, 'updated-elsewhere')
  await main.refreshAvatar(true)
  assert.equal(main.avatar, 'updated-elsewhere')
  await state.store.saveAvatar(null)
  await setImmediate()
  assert.equal(main.avatar, null)
  assert.equal(state.store.avatar, null)
})

test('avatar service failures and late responses cannot replace a saved image or carry it across accounts', async t => {
  const state = fixture(t)
  state.avatarError = { kind: 'network' }
  await state.login()
  assert.equal(state.store.avatar, null)
  assert.equal(state.store.status, 'synced')
  await assert.rejects(state.store.saveAvatar('rejected'), state.avatarError)
  state.avatarError = null
  await state.store.saveAvatar('first')
  const stale = Promise.withResolvers()
  state.duringAvatarRead = () => stale.promise
  const reading = state.store.refreshAvatar(true)
  await state.store.saveAvatar('second')
  stale.resolve()
  await reading
  assert.equal(state.store.avatar, 'second')
  const previous = Promise.withResolvers()
  state.duringAvatarRead = () => previous.promise
  const pending = state.store.refreshAvatar(true)
  await state.store.logout()
  assert.equal(state.store.avatar, null)
  await assert.rejects(state.store.saveAvatar('signed-out'))
  state.duringAvatarRead = undefined
  await state.login('bob')
  previous.resolve()
  await pending
  assert.equal(state.store.avatar, null)
})

test('a device with password storage disabled never restores credentials or overwrites the cloud copy', async t => {
  const state = fixture(t)
  seed(ssh)
  await state.login()
  storage.clear()
  globalThis.remember = false
  await assert.rejects(state.open().initialize())
  assert.equal(state.uploads, 1)
  assert.deepEqual(await connections.list(), [])
})

test('registration, restart and new device preserve connection settings, groups and positions, not local-only secrets', async t => {
  const state = fixture(t)
  seed(
    ssh,
    db,
    docker,
    {
      ...item('file', 'sqlite', { database: '', password: '', ssl: false }),
      port: 0,
    },
    item('cache', 'redis', {
      database: '0',
      password: 'redis-secret',
      ssl: false,
    }),
    local,
    rdp
  )
  await connections.createGroup('docker', 'Engines')
  storage.set('miraihub.ungrouped-positions.v1', '{"docker":0}')
  await state.login()
  assert.equal(state.register, true)
  assert.equal(state.store.status, 'synced')
  assert.equal(state.uploads, 1)
  assert.doesNotMatch(state.content, /local-only|local-script|account-secret/)
  assert.doesNotMatch(storage.get(SYNC_KEY), /secret/)
  await connections.touch('jump')
  await state.open().initialize()
  assert.equal(state.uploads, 1)
  storage.clear()
  seed(local, rdp)
  await state.open().initialize()
  assert.equal(state.uploads, 1)
  assert.deepEqual((await connections.get('jump')).settings, ssh.settings)
  assert.deepEqual(
    (await connections.get('db')).settings.sshTunnel,
    db.settings.sshTunnel
  )
  assert.equal((await connections.get('db')).settings.readOnly, true)
  assert.equal((await connections.get('db')).settings.mysqlFlavor, 'tidb')
  assert.equal((await connections.get('db')).settings.password, 'db-secret')
  assert.equal(
    (await connections.get('cache')).settings.password,
    'redis-secret'
  )
  assert.equal((await connections.get('file')).port, 0)
  assert.deepEqual(
    (await connections.get('container')).settings,
    docker.settings
  )
  assert.deepEqual(await connections.get('shell'), local)
  assert.deepEqual(await connections.get('rdp'), rdp)
  assert.equal((await connections.listGroups())[0].name, 'Engines')
  assert.deepEqual(await connections.listUngroupedPositions(), { docker: 0 })
})

test('deletion syncs, offline changes retry and expired sessions stop requests', async t => {
  const state = fixture(t)
  seed(ssh, db)
  await state.login()
  state.offline = true
  await connections.remove('db')
  await assert.rejects(state.store.sync(), { kind: 'network' })
  assert.equal(state.store.session.user.id, 'alice')
  assert.equal(state.store.status, 'error')
  state.offline = false
  await state.open().initialize()
  assert.deepEqual(
    JSON.parse(state.content).connections.map(i => i.id),
    ['jump']
  )
  await connections.remove('jump')
  await state.store.sync()
  assert.deepEqual(JSON.parse(state.content).connections, [])
  state.expired = true
  await assert.rejects(state.store.sync(), { kind: 'auth' })
  assert.equal(state.store.session, null)
  await state.store.sync()
  assert.equal(state.calls.at(-1), 'cloud_session')
})

test('logout keeps local connections and another account cannot upload them without confirmation', async t => {
  const state = fixture(t)
  seed(ssh)
  await state.login()
  await state.store.logout()
  await state.store.sync()
  assert.equal(state.calls.at(-1), 'cloud_session')
  assert.deepEqual(await connections.get('jump'), ssh)
  state.content = state.etag = null
  await state.login('bob')
  assert.equal(state.store.conflict.otherAccount, true)
  assert.equal(state.content, null)
  await state.store.sync('local')
  assert.equal(state.uploads, 2)
  state.offline = true
  await assert.rejects(state.store.logout(), { kind: 'network' })
  assert.equal(state.store.session, null)
})

test('concurrent edits require a choice bound to the preview, including the version before conditional write', async t => {
  const state = fixture(t)
  seed(ssh)
  await state.login()
  await connections.update('jump', { name: 'local' })
  state.changeRemote(snapshot => (snapshot.connections[0].name = 'remote'))
  await state.store.sync()
  assert.equal(state.store.status, 'conflict')
  assert.equal((await connections.get('jump')).name, 'local')
  state.changeRemote(snapshot => (snapshot.connections[0].name = 'newer'))
  await assert.rejects(state.store.sync('local'))
  assert.equal(state.uploads, 1)
  await state.store.sync()
  await state.store.sync('remote')
  assert.equal((await connections.get('jump')).name, 'newer')
  assert.equal((await connections.get('jump')).lastUsedAt, 99)
  await connections.update('jump', { name: 'again' })
  state.race = true
  const before = storage.get(SYNC_KEY)
  await assert.rejects(state.store.sync(), { kind: 'conflict' })
  assert.equal(storage.get(SYNC_KEY), before)
})

test('new SSH startup commands need confirmation and changes during download survive', async t => {
  const state = fixture(t)
  seed(ssh)
  await state.login()
  state.changeRemote(
    snapshot =>
      (snapshot.connections[0].settings.startupCommand = 'echo review')
  )
  await state.store.sync()
  assert.deepEqual(state.store.conflict.startupCommands, [
    { name: 'jump', command: 'echo review' },
  ])
  assert.equal((await connections.get('jump')).settings.startupCommand, '')
  state.duringDownload = () =>
    connections.update('jump', { name: 'changed while loading' })
  await assert.rejects(state.store.sync('remote'))
  assert.equal((await connections.get('jump')).name, 'changed while loading')
})

test('malformed snapshots do not clear the good copy', async t => {
  const state = fixture(t)
  seed(ssh)
  await state.login()
  storage.set(key, 'not JSON')
  await assert.rejects(state.store.sync())
  assert.equal(state.uploads, 1)
  seed(ssh)
  state.changeRemote(snapshot => snapshot.connections.push(local))
  await assert.rejects(state.store.sync())
  assert.deepEqual(await connections.list(), [ssh])
})

test('loss of the local storage key never uploads a deletion and unencrypted keys keep an absent passphrase', async t => {
  const state = fixture(t)
  const auth = { type: 'privateKey', path: 'C:/fixture/id_ed25519' }
  seed({ ...ssh, settings: { ...ssh.settings, auth } })
  await state.login()
  storage.delete(key)
  await state.store.sync()
  assert.equal(state.store.status, 'conflict')
  assert.equal(state.uploads, 1)
  await state.store.sync('remote')
  assert.deepEqual((await connections.get('jump')).settings.auth, auth)
})
