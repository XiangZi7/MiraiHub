import assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectScope, nextTick, ref } from 'vue'
import { dataModule, sourceLoader } from './helpers/source-module.mjs'

const mock = dataModule(`
  export const calls = []
  export const errors = []
  export const picks = []
  export const toast = { error: error => errors.push(error) }
  export const open = async () => picks.shift()
  export const save = async () => null
  export const useSettings = () => ({ settings: { rememberPasswords: true } })
  export const backupSnapshot = async () => ({connections: [], groups: [], tags: []})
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
  '@/types/connection': dataModule('export const isSshConnection = () => true'),
  '@/utils/connection-backup': dataModule(
    'export const createConnectionBackup = null, parseConnectionBackup = null, restorePlan = null'
  ),
})
const { useSshConfigTransfer } = await load(
  'src/composables/useSshConfigTransfer.ts'
)
const { calls, errors, picks } = await import(mock)
const preview = {
  sourceFormat: 'MiraiHub',
  connections: [{ id: 'one' }, { id: 'two' }],
  includesCredentials: true,
  includesStartupCommands: true,
  warnings: [],
}

/** 每个测试独立打开弹窗，仅使用模拟文件选择和预览接口。 */
function fixture(t) {
  calls.length = errors.length = picks.length = 0
  const opened = ref(true)
  const scope = effectScope()
  t.after(() => scope.stop())
  return { opened, ...scope.run(() => useSshConfigTransfer(opened)) }
}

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
