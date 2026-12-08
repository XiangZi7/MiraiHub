import assert from 'node:assert/strict'
import { test } from 'node:test'
import { effectScope, shallowRef } from 'vue'
import { sourceLoader } from './helpers/source-module.mjs'
const load = sourceLoader()
const { fileIcon } = await load('src/constants/files.ts')
const { databaseInputType } = await load('src/utils/database-value.ts')
const { parseDateValue, formatDateValue, calendarDays, shiftMonth } =
  await load('src/utils/date-value.ts')
const { useFilePaneDrag } = await load(
  'src/components/workspace/useFilePaneDrag.ts'
)
const { terminalPathText } = await load('src/composables/useTerminalInsert.ts')

test('文件图标按格式区分，大小写、点文件、目录和快捷方式有对应图标', () => {
  const formats = [
    'report.DOCX',
    'data.xlsx',
    'slides.pptx',
    'manual.pdf',
    'photo.png',
    'track.flac',
    'movie.mp4',
    'source.ts',
    'index.js',
    'App.vue',
    'backup.zip',
  ]
  assert.equal(
    new Set(formats.map(name => fileIcon(name).icon)).size,
    formats.length
  )
  assert.equal(fileIcon('.env.local').icon, 'lucide:file-cog')
  assert.match(fileIcon('.gitignore').icon, /git/)
  assert.equal(fileIcon('Dockerfile').icon, 'lucide:container')
  assert.match(fileIcon('VS Code.lnk').icon, /symlink/)
  assert.equal(fileIcon('unknown.xyz').icon, 'lucide:file')
  assert.match(fileIcon('photos', 'directory').icon, /folder/)
})

test('日期列按类型挂选择器，值按文本解析和拼回，保留小数秒与时区后缀', () => {
  assert.equal(databaseInputType('date'), 'date')
  assert.equal(databaseInputType('DATETIME(6)'), 'datetime')
  assert.equal(databaseInputType('timestamp(3) with time zone'), 'datetime')
  assert.equal(databaseInputType('time without time zone'), 'time')
  assert.equal(databaseInputType('varchar(32)'), 'text')

  const precise = parseDateValue('2026-11-06 09:30:45.123456+08', 'datetime')
  assert.deepEqual(
    [precise.year, precise.month, precise.day, precise.hour, precise.second],
    [2026, 11, 6, 9, 45]
  )
  assert.equal(
    formatDateValue({ ...precise, day: 7, hour: 0 }, 'datetime'),
    '2026-11-07 00:30:45.123456+08'
  )
  assert.equal(
    formatDateValue(parseDateValue('2026-11-06T09:30', 'datetime'), 'datetime'),
    '2026-11-06 09:30:00'
  )
  assert.equal(
    formatDateValue(
      parseDateValue('2026-11-06 09:30:45.1234567 +08:00', 'datetime'),
      'datetime'
    ),
    '2026-11-06 09:30:45.1234567 +08:00'
  )
  // 零日期、闰年外的 2 月 29 日、超过 24 小时的 TIME 都交给文本框原样保留。
  assert.equal(parseDateValue('0000-00-00', 'date'), null)
  assert.equal(parseDateValue('2025-02-29', 'date'), null)
  assert.equal(parseDateValue('120:30:00', 'time'), null)
  assert.equal(parseDateValue('', 'datetime'), null)
  assert.equal(
    formatDateValue(parseDateValue('0050-03-01', 'date'), 'date'),
    '0050-03-01'
  )

  const days = calendarDays(2026, 11, 1)
  assert.equal(days.length, 42)
  // 2026-11-01 是周日，周一开头时前面补 6 天十月。
  assert.deepEqual(days[6], { year: 2026, month: 11, day: 1, outside: false })
  assert.equal(days[0].outside, true)
  assert.deepEqual(calendarDays(2026, 11, 0)[0].day, 1)
  assert.deepEqual(shiftMonth(2026, 1, -1), { year: 2025, month: 12 })
  assert.deepEqual(shiftMonth(2026, 12, 12), { year: 2027, month: 12 })
})

test('多选拖放匹配本地栏、终端和远端目录，取消和会话切换会撤销手势', t => {
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  const previousRequestFrame = globalThis.requestAnimationFrame
  const previousCancelFrame = globalThis.cancelAnimationFrame
  let frame = null
  globalThis.requestAnimationFrame = callback => {
    frame = callback
    return 1
  }
  globalThis.cancelAnimationFrame = () => {
    frame = null
  }
  const pointerWindow = new EventTarget()
  globalThis.window = pointerWindow
  const target = new EventTarget()
  target.dataset = {
    fileSessionId: 'session',
    fileDropTarget: 'remote',
    fileDirectory: '/srv',
  }
  target.setAttribute = () => {}
  target.removeAttribute = () => {}
  const directoryRow = new EventTarget()
  directoryRow.dataset = {}
  const rowAttributes = new Map()
  directoryRow.setAttribute = (name, value) => rowAttributes.set(name, value)
  directoryRow.removeAttribute = name => rowAttributes.delete(name)
  let list = null
  globalThis.document = {
    elementFromPoint: () => ({
      closest(selector) {
        if (selector === '[data-file-drop-target]') return target
        if (selector === '[data-file-drop-scroll]') return list
        if (selector === '[data-local-drop-directory]')
          return directoryRow.dataset.localDropDirectory ? directoryRow : null
        if (selector === '[data-remote-drop-directory]')
          return directoryRow.dataset.remoteDropDirectory ? directoryRow : null
        return null
      },
    }),
  }
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    if (previousRequestFrame === undefined)
      delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = previousRequestFrame
    if (previousCancelFrame === undefined)
      delete globalThis.cancelAnimationFrame
    else globalThis.cancelAnimationFrame = previousCancelFrame
  })
  const files = ['a', 'b', 'c'].map(name => ({
    name,
    path: `C:/Desktop/${name}`,
    kind: 'file',
  }))
  let selection = files.slice(0, 2).map(file => file.path)
  const container = shallowRef({
    focus() {},
    setPointerCapture() {},
    hasPointerCapture: () => false,
  })
  let drag
  let source = 'local'
  let session = 'session'
  const scope = effectScope()
  scope.run(() => {
    drag = useFilePaneDrag({
      source: () => source,
      sessionId: () => session,
      files: () => files,
      selection: () => selection,
      container,
      select: index => {
        selection = [files[index].path]
      },
    })
  })
  t.after(() => scope.stop())
  const event = (index, x = 10, y = 20) => ({
    button: 0,
    buttons: 1,
    pointerId: 1,
    clientX: x,
    clientY: y,
    target: {
      closest: () => ({ closest: () => ({ dataset: { fileIndex: index } }) }),
    },
    preventDefault() {},
  })
  function pointer(type, x = 100, y = 20) {
    const action = new Event(type, { cancelable: true })
    const { target, preventDefault, ...coordinates } = event(0, x, y)
    Object.assign(action, coordinates)
    pointerWindow.dispatchEvent(action)
  }
  const received = []
  target.addEventListener('mirai-file-drop', event =>
    received.push(event.detail)
  )
  directoryRow.addEventListener('mirai-file-drop', event =>
    received.push(event.detail)
  )
  assert.equal(drag.start(event(0)), true)
  assert.equal(selection.length, 2)
  pointer('pointermove')
  pointer('pointerup')
  assert.equal(received.length, 1)
  assert.deepEqual(
    received[0].files.map(file => file.name),
    ['a', 'b']
  )
  assert.equal(received[0].directory, '/srv')
  target.dataset.fileSessionId = 'other-session'
  drag.start(event(0))
  pointer('pointermove')
  pointer('pointerup')
  assert.equal(received.length, 1)
  target.dataset.fileSessionId = 'session'
  drag.start(event(0))
  pointer('pointermove')
  drag.cancel()
  pointer('pointerup')
  assert.equal(received.length, 1)

  target.dataset.fileDropTarget = 'terminal'
  delete target.dataset.fileDirectory
  target.dataset.fileTerminalSource = 'local'
  drag.start(event(0))
  pointer('pointermove')
  pointer('pointerup')
  assert.deepEqual(
    received[1].files.map(file => file.path),
    files.slice(0, 2).map(file => file.path)
  )

  drag.start(event(0))
  pointer('pointermove')
  target.dataset.fileTerminalSource = 'remote'
  pointer('pointerup')
  assert.equal(received.length, 2)

  source = 'remote'
  for (const file of files) file.path = `/srv/${file.name}`
  files[0].kind = 'directory'
  selection = files.slice(0, 2).map(file => file.path)
  target.dataset.fileDropTarget = 'remote'
  target.dataset.fileDirectory = '/srv'
  drag.start(event(0))
  pointer('pointermove')
  pointer('pointerup')
  assert.equal(received.length, 2)

  for (const invalid of ['/srv/a', '/srv/a/child']) {
    directoryRow.dataset.remoteDropDirectory = invalid
    drag.start(event(0))
    pointer('pointermove')
    assert.equal(rowAttributes.has('data-file-drag-over'), false)
    pointer('pointerup')
    assert.equal(received.length, 2)
  }

  directoryRow.dataset.remoteDropDirectory = '/srv/abc'
  drag.start(event(0))
  pointer('pointermove')
  assert.equal(drag.preview.count, 2)
  assert.equal(rowAttributes.get('data-file-drag-over'), 'true')
  pointer('pointerup')
  assert.equal(rowAttributes.has('data-file-drag-over'), false)
  assert.deepEqual(received[2], {
    source: 'remote',
    sessionId: 'session',
    directory: '/srv/abc',
    files: files.slice(0, 2),
  })

  delete directoryRow.dataset.remoteDropDirectory
  target.dataset.fileSessionId = 'other-session'
  drag.start(event(0))
  pointer('pointermove')
  pointer('pointerup')
  assert.equal(received[3].sessionId, 'session')
  assert.equal(received[3].source, 'remote')
  assert.equal(received[3].directory, '/srv')
  assert.equal(received[3].files.length, 2)

  directoryRow.dataset.remoteDropDirectory = '/srv/sub'
  drag.start(event(0))
  pointer('pointermove')
  pointer('pointerup')
  assert.equal(received[4].directory, '/srv/sub')
  drag.start(event(0))
  pointer('pointermove')
  session = 'reconnected'
  pointer('pointerup')
  assert.equal(received.length, 5)

  session = 'session'
  target.dataset.fileSessionId = session
  source = 'local'
  for (const file of files) file.path = `C:/Desktop/${file.name}`
  selection = files.slice(0, 2).map(file => file.path)
  drag.start(event(0))
  pointer('pointermove')
  assert.equal(rowAttributes.get('data-file-drag-over'), 'true')
  pointer('pointerup')
  assert.equal(received[5].directory, '/srv/sub')
  assert.equal(received[5].files.length, 2)

  source = 'remote'
  for (const file of files) file.path = `/srv/${file.name}`
  selection = files.slice(0, 2).map(file => file.path)
  target.dataset.fileDropTarget = 'local'
  target.dataset.fileDirectory = 'C:/Desktop'
  delete directoryRow.dataset.remoteDropDirectory
  list = {
    scrollTop: 0,
    scrollHeight: 300,
    clientHeight: 120,
    getBoundingClientRect: () => ({ top: 0, bottom: 120, height: 120 }),
  }
  drag.start(event(0))
  pointer('pointermove', 100, 114)
  assert.ok(list.scrollTop > 0)
  assert.ok(frame)
  directoryRow.dataset.localDropDirectory = 'C:/Desktop/new'
  frame()
  assert.equal(rowAttributes.get('data-file-drag-over'), 'true')
  pointer('pointerup', 100, 114)
  assert.equal(received[6].directory, 'C:/Desktop/new')
  assert.equal(received[6].files.length, 2)
  assert.equal(frame, null)
  assert.equal(rowAttributes.has('data-file-drag-over'), false)
})

test('文件路径按终端类型引用，拒绝可能作为输入控制键的字符', () => {
  const windows = 'D:\\项目\\a b.txt'
  assert.equal(
    terminalPathText([windows, 'D:\\other'], 'cmd'),
    '"D:\\项目\\a b.txt" "D:\\other"'
  )
  assert.equal(terminalPathText([windows], 'git-bash'), "'D:/项目/a b.txt'")
  assert.equal(
    terminalPathText(["D:\\O'Brien\\file.txt"], 'powershell'),
    "'D:\\O''Brien\\file.txt'"
  )
  assert.equal(
    terminalPathText(["/srv/O'Brien/$notes"]),
    "'/srv/O'\\''Brien/$notes'"
  )
  assert.equal(terminalPathText(['/srv/line\nbreak']), '')
  assert.equal(terminalPathText(['D:\\%CD%\\file.txt'], 'cmd'), '')
})
