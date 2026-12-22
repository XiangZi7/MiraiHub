import assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectScope, nextTick, ref } from 'vue'
import { dataModule, sourceLoader } from './helpers/source-module.mjs'

const mock = dataModule(`
  export const calls = []
  export const errors = []
  export const picks = []
  export const files = []
  export const current = { connections: [], groups: [], tags: [] }
  export const restored = []
  export const settings = { rememberPasswords: true }
  export const toast = { error: error => errors.push(error), success() {}, info() {} }
  export const open = async () => picks.shift()
  export const save = async () => picks.shift()
  export const useSettings = () => ({ settings })
  export const settingsSnapshot = () => settings
  export const settingNumber = (_, value) => value
  export const backupSnapshot = async () => current
  export const writeSshConfigBackup = async (path, payload, password, full) =>
    files.push({path, payload, password, full})
  export const importSshConfigBackup = async (path, password, selected, credentials, startup) => {
    calls.push({ path, password, selected, credentials, startup })
    return files[0].payload
  }
  export const applyBackupSnapshot = (_, next) => restored.push(next)
  export const errorMessage = error => error.message
  export const previewSshConfigBackup = (path, password) => new Promise((resolve, reject) => {
    calls.push({path, password, resolve, reject})
  })
  export const i18n = { global: { t: key => key } }
`)
const load = sourceLoader({
  '@/i18n': mock,
  '@tauri-apps/plugin-dialog': mock,
  '@/api/connections': mock,
  '@/api/operations': mock,
  '@/composables/useSettings': mock,
  '@/composables/useToast': mock,
})
const { useSshConfigTransfer } = await load(
  'src/composables/useSshConfigTransfer.ts'
)
const { calls, errors, picks, current, files, restored, settings } =
  await import(mock)
const preview = {
  sourceFormat: 'MiraiHub',
  connections: [{ id: 'one' }, { id: 'two' }],
  includesCredentials: true,
  includesStartupCommands: true,
  warnings: [],
}

/** 每个测试独立打开弹窗，仅使用模拟文件选择和预览接口。 */
function fixture(t, connections = []) {
  calls.length =
    errors.length =
    picks.length =
    files.length =
    restored.length =
      0
  settings.rememberPasswords = true
  current.connections = connections
  current.groups = []
  current.tags = []
  const opened = ref(true)
  const scope = effectScope()
  t.after(() => scope.stop())
  return { opened, ...scope.run(() => useSshConfigTransfer(opened)) }
}

/** 仅使用测试密文和虚构路径，原生读写边界由上方的 mock 隔离。 */
function servers() {
  const common = {
    name: 'Test',
    username: 'user',
    host: 'test.example',
    port: 22,
    group: 'Machines',
    createdAt: 1,
    tags: ['test'],
  }
  return [
    {
      ...common,
      id: 'ssh',
      kind: 'ssh',
      settings: {
        auth: { type: 'password', password: 'ssh-secret' },
        proxy: {
          kind: 'http',
          host: 'proxy.example',
          port: 8080,
          username: 'proxy',
          password: 'proxy-secret',
        },
        startupCommand: 'echo startup',
      },
    },
    {
      ...common,
      id: 'key',
      kind: 'ssh',
      settings: {
        auth: {
          type: 'privateKey',
          path: 'C:/key-secret',
          passphrase: 'key-phrase-secret',
        },
        jumpHostIds: ['ssh'],
      },
    },
    {
      ...common,
      id: 'rdp',
      kind: 'rdp',
      port: 3390,
      username: 'ACME\\operator',
      settings: {
        rdpCredential: 'source-device-secret',
        resolution: { width: 1920, height: 1080 },
        scale: 'fit',
      },
    },
    { ...common, id: 'db', kind: 'mysql', settings: { password: 'db-secret' } },
    { ...common, id: 'local', kind: 'local', settings: { shell: 'cmd' } },
  ]
}

test('默认全选 SSH 和 RDP，完整备份须设置密码且只传递所选服务器的凭据', async t => {
  const { state, exportItems, exportSelected } = fixture(t, servers())
  await nextTick()
  assert.deepEqual(state.selectedExportIds, ['ssh', 'key', 'rdp'])
  assert.equal(state.exportBasicOnly, false)
  assert.deepEqual(
    exportItems.value.map(i => [i.kind, i.authType, i.hasCredentials]),
    [
      ['ssh', 'password', true],
      ['ssh', 'privateKey', true],
      ['rdp', 'password', true],
    ]
  )
  assert.doesNotMatch(JSON.stringify(exportItems.value), /secret/)
  assert.equal(await exportSelected(), false)
  assert.equal(files.length, 0)
  current.groups = [
    { name: 'Machines', kind: 'ssh' },
    { name: 'Machines', kind: 'database' },
  ]
  current.tags = [{ name: 'test' }, { name: 'unrelated' }]
  state.selectedExportIds = ['key', 'rdp']
  state.exportPassword = 'backup-password'
  picks.push('D:/test.json')
  assert.equal(await exportSelected(), true)
  const [{ full, password, payload }] = files
  assert.equal(full, true)
  assert.equal(password, 'backup-password')
  assert.equal(state.exportPassword, '')
  assert.deepEqual(payload.connections, current.connections.slice(1, 3))
  assert.deepEqual(payload.groups, [current.groups[0]])
  assert.deepEqual(payload.tags, [current.tags[0]])
})

test('仅基础信息保留账号和显示选项，去掉代理、登录和密钥凭据及启动命令', async t => {
  const { state, exportSelected } = fixture(t, servers())
  await nextTick()
  state.exportBasicOnly = true
  state.exportPassword = 'unused-password'
  picks.push('D:/basic.json')
  assert.equal(await exportSelected(), true)
  const [{ full, password, payload }] = files
  assert.equal(full, false)
  assert.equal(password, '')
  assert.doesNotMatch(JSON.stringify(payload), /secret|echo startup/)
  assert.equal(payload.connections[2].username, 'ACME\\operator')
  assert.equal(payload.connections[2].settings.scale, 'fit')
  assert.equal(
    current.connections[2].settings.rdpCredential,
    'source-device-secret'
  )
})

test('原生恢复的 RDP 密文、私钥新路径、密码、代理和跳板配置均能写入，启动命令独立授权', async t => {
  const { state, importSelected } = fixture(t)
  await nextTick()
  const connections = servers().slice(0, 3)
  connections[2].settings.rdpCredential = 'destination-device-secret'
  connections[1].settings.auth.path = 'D:/test/restored-key'
  files.push({
    payload: {
      format: 'miraihub-connections',
      version: 1,
      createdAt: 1,
      includesCredentials: true,
      connections,
      groups: [],
      tags: [],
    },
  })
  state.importPreview = preview
  state.selectedImportIds = ['ssh', 'key', 'rdp']
  state.importCredentials = true
  assert.equal(await importSelected(), true)
  assert.equal(calls[0].credentials, true)
  const [ssh, key, rdp] = restored[0].connections
  assert.equal(ssh.settings.auth.password, 'ssh-secret')
  assert.equal(ssh.settings.startupCommand, '')
  assert.deepEqual(ssh.settings.proxy, connections[0].settings.proxy)
  assert.deepEqual(key.settings.auth, connections[1].settings.auth)
  assert.deepEqual(key.settings.jumpHostIds, ['ssh'])
  assert.deepEqual(rdp.settings, connections[2].settings)
  settings.rememberPasswords = false
  assert.equal(await importSelected(), true)
  assert.equal(calls[1].credentials, false)
  assert.doesNotMatch(
    JSON.stringify(restored[1]),
    /secret|restored-key|rdpCredential/
  )
})

test('选择文件直接预览，取消选择保留结果，启动命令默认不勾选', async t => {
  const { chooseImportFile, state } = fixture(t)
  picks.push('D:/demo.json', null)
  const pending = chooseImportFile()
  await nextTick()
  assert.equal(calls[0].path, 'D:/demo.json')
  assert.equal(calls[0].password, '')
  calls[0].resolve(preview)
  await pending
  assert.equal(state.previewStatus, 'ready')
  assert.equal(state.importStartupCommands, false)
  state.selectedImportIds = ['two']
  await chooseImportFile()
  assert.deepEqual(state.selectedImportIds, ['two'])
  assert.equal(calls.length, 1)
})

test('粘贴路径自动识别，覆盖旧请求，关闭后忽略迟到的结果', async t => {
  const { opened, editImportPath, previewImport, state } = fixture(t)
  editImportPath('D:/first.json')
  const first = previewImport()
  editImportPath('"D:/new file.json"')
  await new Promise(resolve => setTimeout(resolve, 340))
  assert.equal(calls.length, 2)
  assert.equal(calls[1].path, 'D:/new file.json')
  calls[1].resolve(preview)
  await nextTick()
  calls[0].reject(new Error('old'))
  await first
  assert.equal(errors.length, 0)
  assert.deepEqual(state.selectedImportIds, ['one', 'two'])
  const stale = previewImport()
  opened.value = false
  await nextTick()
  opened.value = true
  await nextTick()
  calls[2].resolve(preview)
  await stale
  assert.equal(state.importPreview, null)
  assert.equal(state.importPath, '')
})

test('仅在加密备份需要口令时请求输入，换文件清除旧密码与选择', async t => {
  const { editImportPath, previewImport, state } = fixture(t)
  editImportPath('D:/encrypted.json')
  const first = previewImport()
  calls[0].reject(new Error('备份密码需为 10–1024 字节'))
  await first
  assert.equal(state.previewStatus, 'locked')
  assert.equal(errors.length, 0)
  state.importPassword = 'demo-only-text'
  const unlock = previewImport()
  calls[1].resolve(preview)
  await unlock
  assert.equal(state.previewStatus, 'ready')
  assert.equal(state.importCredentials, true)
  state.importStartupCommands = true
  editImportPath('D:/other.json')
  assert.equal(state.importPassword, '')
  assert.equal(state.importCredentials, false)
  assert.equal(state.importStartupCommands, false)
  assert.deepEqual(state.selectedImportIds, [])
  const other = previewImport()
  calls[2].reject(new Error('invalid file'))
  await other
  assert.equal(state.previewStatus, 'failed')
  assert.equal(errors.length, 1)
})
