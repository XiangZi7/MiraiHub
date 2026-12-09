import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sourceLoader } from './helpers/source-module.mjs'

const { databaseAdPolicyOverview } = await sourceLoader()(
  'src/utils/database-ad-policy-overview.ts'
)

const overview = (config, locale = 'zh-CN') =>
  databaseAdPolicyOverview(JSON.stringify(config), locale)
const field = (group, path) => group.fields.find(item => item.path === path)

test('截图里的买量激励开关关闭，其他已保存的等待和触点都用中文显示', () => {
  const [paid, rewarded] = overview({
    paid_entry: {
      auto_start_seconds: 3,
      close_starts_ad: true,
      enabled: false,
      episode_auto_start_seconds: 0,
      episode_window_enabled: true,
      episode_windows: {},
      home_enabled: true,
      repeat_seconds: 0,
    },
    rewarded: { enabled: true, unlock_enabled: true, ad_unit_id: 'ad123' },
  })

  assert.equal(paid.label, '买量激励')
  assert.deepEqual(paid.status, { label: '已关闭', tone: 'disabled' })
  assert.equal(field(paid, '/paid_entry/auto_start_seconds').value, '3 秒')
  assert.match(paid.description, /仅保留设置/)
  assert.equal(
    field(paid, '/paid_entry/episode_auto_start_seconds').value,
    '播到设定位置即播放广告'
  )
  assert.equal(
    field(paid, '/paid_entry/repeat_seconds').value,
    '满足条件即再播'
  )
  assert.equal(
    field(paid, '/paid_entry/close_starts_ad').value,
    '关闭时播放广告'
  )
  assert.equal(field(paid, '/paid_entry/episode_windows').value, '未配置')
  assert.equal(field(rewarded, '/rewarded/ad_unit_id').value, 'ad123')
  assert.equal(field(rewarded, '/rewarded/unlock_enabled').value, '已开启')
})

test('两道总开关和广告位分别决定配置状态，保留买量激励开关的实际值', () => {
  const paid = { enabled: true }
  const [blocked] = overview({
    paid_entry: paid,
    rewarded: { enabled: false, ad_unit_id: 'ad1' },
  })
  const [missing] = overview({
    paid_entry: paid,
    rewarded: { enabled: true, ad_unit_id: '' },
  })
  const [enabled] = overview({
    paid_entry: paid,
    rewarded: { enabled: true, ad_unit_id: 'ad1' },
  })

  assert.deepEqual(blocked.status, {
    label: '激励广告已关闭',
    tone: 'disabled',
  })
  assert.deepEqual(missing.status, { label: '缺少广告位', tone: 'disabled' })
  assert.deepEqual(enabled.status, { label: '开关已开启', tone: 'enabled' })
  assert.equal(field(blocked, '/paid_entry/enabled').value, '已开启')
  assert.match(
    field(enabled, '/paid_entry/enabled').description,
    /通过广告投放进入/
  )
})

test('空计时表示手动开始或结束连播，关闭弹窗时也可结束流程', () => {
  const [paid] = overview({
    paid_entry: {
      auto_start_seconds: null,
      episode_auto_start_seconds: null,
      repeat_seconds: null,
      close_starts_ad: false,
      episode_windows: { 1: null, 2: { start_seconds: 1, end_seconds: 2 } },
    },
  })

  assert.equal(
    field(paid, '/paid_entry/auto_start_seconds').value,
    '等待手动开始'
  )
  assert.equal(
    field(paid, '/paid_entry/episode_auto_start_seconds').value,
    '等待手动开始'
  )
  assert.equal(field(paid, '/paid_entry/repeat_seconds').value, '结束本轮连播')
  assert.equal(
    field(paid, '/paid_entry/close_starts_ad').value,
    '关闭时结束本次激励'
  )
  assert.equal(field(paid, '/paid_entry/episode_windows').value, '2 集')
  assert.equal(field(paid, '/paid_entry/home_enabled'), undefined)
})

test('插屏策略按区域语言显示开关、秒数和原始广告位，状态独立于激励广告', () => {
  const [interstitial, version] = overview(
    {
      interstitial: {
        enabled: false,
        start_seconds: 30,
        interval_seconds: 60,
        ad_unit_id: 'ad456',
      },
      disabled_version: '20261209',
    },
    'en-US'
  )

  assert.equal(interstitial.label, 'Interstitial ads')
  assert.deepEqual(interstitial.status, { label: 'Off', tone: 'disabled' })
  assert.equal(field(interstitial, '/interstitial/start_seconds').value, '30 s')
  assert.equal(
    field(interstitial, '/interstitial/interval_seconds').value,
    '60 s'
  )
  assert.equal(field(interstitial, '/interstitial/ad_unit_id').value, 'ad456')
  assert.equal(field(version, '/disabled_version').value, '20261209')
})

test('只显示认识的页面覆盖和字段，不为继承设置补造默认值', () => {
  const [paid, home] = overview(
    {
      paid_entry: { enabled: true },
      pages: {
        theater: {
          paid_entry: { enabled: false, auto_start_seconds: 0 },
          interstitial: { interval_seconds: 90 },
          priority: 'interstitial',
        },
        custom: { paid_entry: { enabled: false } },
      },
    },
    'zh-Hant'
  )

  assert.equal(paid.fields.length, 1)
  assert.equal(home.label, '首页覆盖')
  assert.equal(
    field(home, '/pages/theater/paid_entry/enabled').label,
    '本页买量激励'
  )
  assert.deepEqual(
    home.fields.map(({ path, value }) => [path, value]),
    [
      ['/pages/theater/paid_entry/enabled', '已关闭'],
      ['/pages/theater/paid_entry/auto_start_seconds', '满足条件即播放'],
      ['/pages/theater/interstitial/interval_seconds', '90 秒'],
      ['/pages/theater/priority', '插屏广告'],
    ]
  )
})

test('无效 JSON 或未知策略不生成概览', () => {
  assert.deepEqual(databaseAdPolicyOverview('{', 'zh-CN'), [])
  assert.deepEqual(overview([]), [])
  assert.deepEqual(overview({ policy: 'value' }), [])
  assert.deepEqual(overview({ paid_entry: { enabled: 'true' } }), [])
  assert.deepEqual(overview({ interstitial: { start_seconds: 0 } }), [])
})

test('概览的布尔项保留实际状态和合适的业务标签', () => {
  const [paid, rewarded, interstitial, home] = overview({
    paid_entry: {
      enabled: false,
      home_enabled: true,
      close_starts_ad: false,
      episode_window_enabled: true,
      auto_start_seconds: 0,
    },
    rewarded: { enabled: false, unlock_enabled: true },
    interstitial: { enabled: false },
    pages: {
      theater: {
        paid_entry: { enabled: false, close_starts_ad: true },
        interstitial: { enabled: true },
      },
    },
  })

  assert.deepEqual(
    paid.fields.map(({ value, checked }) => [value, checked]),
    [
      ['已关闭', false],
      ['已开启', true],
      ['满足条件即播放', undefined],
      ['关闭时结束本次激励', false],
      ['已开启', true],
    ]
  )
  assert.ok(paid.fields.every(item => item.switchDisabledReason === undefined))
  assert.equal(field(rewarded, '/rewarded/unlock_enabled').checked, true)
  assert.equal(
    field(rewarded, '/rewarded/unlock_enabled').switchDisabledReason,
    undefined
  )
  assert.equal(field(interstitial, '/interstitial/enabled').checked, false)
  assert.deepEqual(
    home.fields.map(({ checked, switchDisabledReason }) => [
      checked,
      switchDisabledReason,
    ]),
    [
      [false, undefined],
      [true, undefined],
      [true, undefined],
    ]
  )
})

test('只有关闭的广告总开关需要有效的广告位才能开启', () => {
  const adTypes = ['rewarded', 'interstitial']
  for (const adType of adTypes) {
    const path = '/' + adType + '/enabled'
    for (const ad_unit_id of [
      undefined,
      null,
      10,
      '',
      ' \t ',
      'a'.repeat(129),
    ]) {
      const [group] = overview({ [adType]: { enabled: false, ad_unit_id } })
      const master = field(group, path)
      assert.equal(master.checked, false)
      assert.equal(
        master.switchDisabledReason,
        '请先在 JSON 中填写有效的广告位 ID。'
      )
    }

    const [valid] = overview({
      [adType]: { enabled: false, ad_unit_id: ' ' + 'a'.repeat(128) + ' ' },
    })
    assert.equal(field(valid, path).switchDisabledReason, undefined)

    const [alreadyOn] = overview({
      [adType]: { enabled: true, ad_unit_id: '' },
    })
    assert.equal(field(alreadyOn, path).switchDisabledReason, undefined)
  }

  const [english] = overview({ rewarded: { enabled: false } }, 'en-US')
  assert.equal(
    field(english, '/rewarded/enabled').switchDisabledReason,
    'Enter a valid ad unit ID in the JSON first.'
  )
})
