type PolicyTone = 'enabled' | 'disabled'

export interface DatabaseAdPolicyField {
  path: string
  label: string
  value: string
  description: string
  tone?: PolicyTone
  checked?: boolean
  switchDisabledReason?: string
}

export interface DatabaseAdPolicyGroup {
  id: string
  label: string
  status?: { label: string; tone: PolicyTone }
  description?: string
  fields: DatabaseAdPolicyField[]
}

type Copy = readonly [zh: string, en: string]
type Translate = (copy: Copy) => string
type DisplayValue = Pick<DatabaseAdPolicyField, 'value' | 'tone' | 'checked'>
type FieldFormat = (value: unknown, t: Translate) => DisplayValue | null
type Setting = readonly [
  key: string,
  label: Copy,
  description: Copy,
  format: FieldFormat,
]

const enabled: Copy = ['已开启', 'On']
const disabled: Copy = ['已关闭', 'Off']
const unset: Copy = ['未配置', 'Not configured']
const invalidAdUnit: Copy = [
  '请先在 JSON 中填写有效的广告位 ID。',
  'Enter a valid ad unit ID in the JSON first.',
]

const noAdUnit: Copy = ['缺少广告位', 'Missing ad unit']
const manualStart: Copy = ['等待手动开始', 'Wait for manual start']
const paidInactive: Copy = [
  '当前买量激励未生效。下方参数仅保留设置。',
  'Paid-entry rewards are inactive. The settings below are saved for later.',
]

/** 把可解析的 JSON 对象用于字段读取，跳过数组、标量和空值。 */
function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** 将开关值转换成短标签和界面状态。 */
const switchValue: FieldFormat = (value, t) =>
  typeof value === 'boolean'
    ? {
        value: t(value ? enabled : disabled),
        tone: value ? 'enabled' : 'disabled',
        checked: value,
      }
    : null

/** 保留广告位编号与版本号等用户需要核对的实际值。 */
const textValue: FieldFormat = (value, t) =>
  typeof value === 'string' ? { value: value || t(unset) } : null

/** 广告计时取整数秒，首次插屏和插屏间隔要求至少一秒。 */
const positiveSeconds: FieldFormat = (value, t) =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value > 0 &&
  value <= 86400
    ? { value: t([value + ' 秒', value + ' s']) }
    : null

/** 买量激励各个计时项的零值和空值有各自的业务含义。 */
function rewardSeconds(immediate: Copy, noTimer: Copy): FieldFormat {
  return (value, t) => {
    if (value === 0 || value === null)
      return { value: t(value === 0 ? immediate : noTimer) }
    return positiveSeconds(value, t)
  }
}

/** 保留旧版逐集设置的数量，新版的位置由剧集表提供。 */
const episodeWindowCount: FieldFormat = (value, t) => {
  const windows = asObject(value)
  if (!windows) return null
  const count = Object.keys(windows).length
  if (count === 0) return { value: t(unset) }
  return {
    value: t([count + ' 集', count + (count === 1 ? ' episode' : ' episodes')]),
  }
}

/** 关闭弹窗时使用用户动作描述，直接说明配置结果。 */
const dismissAction: FieldFormat = (value, t) =>
  typeof value === 'boolean'
    ? {
        value: value
          ? t(['关闭时播放广告', 'Play the ad on dismissal'])
          : t(['关闭时结束本次激励', 'End the reward flow on dismissal']),
        checked: value,
      }
    : null

/** 按保存的优先级展示广告类型名称。 */
const priorityValue: FieldFormat = (value, t) => {
  if (value === 'rewarded') return { value: t(['激励广告', 'Rewarded ad']) }
  if (value === 'interstitial')
    return { value: t(['插屏广告', 'Interstitial ad']) }
  if (value === null)
    return { value: t(['继承默认优先级', 'Use default priority']) }
  return null
}

const paidSettings: Setting[] = [
  [
    'enabled',
    ['买量激励总开关', 'Paid-entry rewards'],
    [
      '面向通过广告投放进入的用户。需要开启激励广告并配置广告位。实际展示还取决于页面、会话和设备。',
      'Applies to users who arrived through an ad campaign. Rewarded ads and an ad unit are required. Delivery depends on the page, session and device.',
    ],
    switchValue,
  ],
  [
    'home_enabled',
    ['首页买量激励', 'Home-page rewards'],
    [
      '首页是否开启买量激励，可用首页的页面覆盖单独设置。',
      'Controls paid-entry rewards on the home page. The home-page override takes precedence.',
    ],
    switchValue,
  ],
  [
    'auto_start_seconds',
    ['首次自动播放等待', 'Wait before the first reward ad'],
    [
      '等待这段时间后自动播放第一条广告。选择手动开始时，剧集播到广告位置也会等待用户操作。',
      'Delay before the first paid-entry ad starts automatically. Manual start also applies at an episode ad cue.',
    ],
    rewardSeconds(['满足条件即播放', 'Play when eligible'], manualStart),
  ],
  [
    'episode_auto_start_seconds',
    ['剧集播到广告位置后等待', 'Wait at an episode ad cue'],
    [
      '播到剧集设定的广告位置后，等待指定秒数再播广告。需要开启首次自动播放。',
      'The timer starts at the episode ad cue and requires automatic start to be enabled.',
    ],
    rewardSeconds(
      ['播到设定位置即播放广告', 'Play at the cue when eligible'],
      manualStart
    ),
  ],
  [
    'repeat_seconds',
    ['连续播放等待', 'Wait before the next reward ad'],
    [
      '上一次买量激励广告关闭后，到下一次自动播放前的等待时间。',
      'Delay after a paid-entry ad is closed and before the next automatic ad.',
    ],
    rewardSeconds(
      ['满足条件即再播', 'Play again when eligible'],
      ['结束本轮连播', 'End this ad sequence']
    ),
  ],
  [
    'close_starts_ad',
    ['关闭弹窗时播放广告', 'Play ad when the reward prompt closes'],
    [
      '用户关闭弹窗时，选择播放广告或结束本次买量激励流程。',
      'Determines whether closing the prompt plays the ad or ends the current paid-entry reward flow.',
    ],
    dismissAction,
  ],
  [
    'episode_window_enabled',
    ['按剧集进度触发广告', 'Use episode ad cues'],
    [
      '从剧集表读取开始播放和触发广告的位置。',
      'Uses the playback start and ad cue times stored for each episode.',
    ],
    switchValue,
  ],
  [
    'episode_windows',
    ['旧版逐集设置', 'Legacy episode rules'],
    [
      '仅供核对旧版设置。当前播放使用剧集表中的位置。',
      'For reference. Current playback uses timings from the episode table.',
    ],
    episodeWindowCount,
  ],
]

const rewardedSettings: Setting[] = [
  [
    'enabled',
    ['激励广告总开关', 'Rewarded ads'],
    [
      '控制买量激励和单集激励解锁。',
      'Controls paid-entry rewards and reward-based episode unlocks.',
    ],
    switchValue,
  ],
  [
    'unlock_enabled',
    ['看广告解锁单集', 'Unlock an episode by watching an ad'],
    [
      '允许完整看完广告的用户解锁单集。需要开启激励广告和登录，并配置广告位。',
      'A full ad view can unlock an episode. Rewarded ads, sign-in and an ad unit are required.',
    ],
    switchValue,
  ],
  [
    'ad_unit_id',
    ['激励广告位 ID', 'Rewarded ad unit ID'],
    [
      '开启激励广告时须配置 TikTok 广告位。',
      'A TikTok ad unit is required when rewarded ads are on.',
    ],
    textValue,
  ],
]

const interstitialSettings: Setting[] = [
  [
    'enabled',
    ['插屏广告总开关', 'Interstitial ads'],
    [
      '控制插屏广告。展示还取决于用户是否通过广告投放进入、当前页面和设备。',
      'Controls interstitial ads. Delivery also depends on how the user arrived, the page and the device.',
    ],
    switchValue,
  ],
  [
    'start_seconds',
    ['首次插屏等待', 'Wait before the first interstitial'],
    [
      '首次插屏前累计的可计时前台时间。',
      'Eligible time in the foreground before the first interstitial.',
    ],
    positiveSeconds,
  ],
  [
    'interval_seconds',
    ['后续插屏间隔', 'Time between interstitials'],
    [
      '相邻两次插屏之间累计的可计时前台时间。',
      'Eligible time in the foreground between interstitials.',
    ],
    positiveSeconds,
  ],
  [
    'ad_unit_id',
    ['插屏广告位 ID', 'Interstitial ad unit ID'],
    [
      '开启插屏广告时须配置 TikTok 广告位。',
      'A TikTok ad unit is required when interstitial ads are on.',
    ],
    textValue,
  ],
]

const pagePaidSettings: Setting[] = [
  [
    'enabled',
    ['本页买量激励', 'Paid-entry rewards on this page'],
    [
      '只影响当前页面。需要开启买量激励和激励广告的总开关。',
      'Applies only to this page. Both paid-entry rewards and rewarded ads must be enabled globally.',
    ],
    switchValue,
  ],
  ...paidSettings.filter(
    ([key]) =>
      key !== 'enabled' && key !== 'home_enabled' && key !== 'episode_windows'
  ),
]

const pageInterstitialSettings: Setting[] = [
  [
    'enabled',
    ['本页插屏广告', 'Interstitial ads on this page'],
    [
      '只影响当前页面。需要开启插屏广告总开关。',
      'Applies only to this page. Interstitial ads must be enabled globally.',
    ],
    switchValue,
  ],
  ...interstitialSettings.filter(
    ([key]) => key !== 'enabled' && key !== 'ad_unit_id'
  ),
]

const pageNames = {
  theater: ['首页覆盖', 'Home override'],
  watch: ['播放页覆盖', 'Playback override'],
  profile: ['我的页覆盖', 'Profile override'],
  discovery: ['发现页覆盖', 'Discovery override'],
  favorites: ['收藏页覆盖', 'Favorites override'],
  history: ['历史页覆盖', 'History override'],
  language: ['语言设置页覆盖', 'Language settings override'],
} as const satisfies Record<string, Copy>

/** 开启广告总开关前，按后端规则校验去除首尾空白后的广告位 ID。 */
function canEnableAdUnit(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const length = [...value.trim()].length
  return length > 0 && length <= 128
}

/** 将实际保存且类型正确的字段展开为可阅读的值，缺省项继续由后端处理。 */
function policyFields(
  data: unknown,
  settings: readonly Setting[],
  pointer: string,
  t: Translate
): DatabaseAdPolicyField[] {
  const policy = asObject(data)
  if (!policy) return []
  return settings.flatMap(([key, label, description, format]) => {
    const display = format(policy[key], t)
    if (!display) return []
    const field: DatabaseAdPolicyField = {
      path: pointer + '/' + key,
      label: t(label),
      description: t(description),
      ...display,
    }
    if (
      (pointer === '/rewarded' || pointer === '/interstitial') &&
      key === 'enabled' &&
      display.checked === false &&
      !canEnableAdUnit(policy.ad_unit_id)
    )
      field.switchDisabledReason = t(invalidAdUnit)

    return [field]
  })
}

/** 状态只表示当前行的配置，实际展示仍由服务端按各次会话决定。 */
function policyStatus(
  value: unknown,
  blockedBy: Copy | undefined,
  t: Translate
): DatabaseAdPolicyGroup['status'] {
  if (value === false) return { label: t(disabled), tone: 'disabled' }
  if (blockedBy) return { label: t(blockedBy), tone: 'disabled' }
  if (value === true)
    return { label: t(['开关已开启', 'Switch is on']), tone: 'enabled' }
  return undefined
}

/** 识别管理端广告策略并生成包含当前配置值的中英文概览。 */
export function databaseAdPolicyOverview(
  source: string,
  locale: string
): DatabaseAdPolicyGroup[] {
  let json: unknown
  try {
    json = JSON.parse(source)
  } catch {
    return []
  }
  const policy = asObject(json)
  if (!policy) return []

  const t: Translate = copy => copy[/^zh/i.test(locale) ? 0 : 1]
  const paid = asObject(policy.paid_entry)
  const rewarded = asObject(policy.rewarded)
  const interstitial = asObject(policy.interstitial)
  const rewardUnitMissing =
    typeof rewarded?.ad_unit_id === 'string' && !rewarded.ad_unit_id.trim()
  const interstitialUnitMissing =
    typeof interstitial?.ad_unit_id === 'string' &&
    !interstitial.ad_unit_id.trim()
  const paidBlocked =
    rewarded?.enabled === false
      ? (['激励广告已关闭', 'Rewarded ads are off'] as const)
      : rewardUnitMissing
        ? noAdUnit
        : undefined
  const paidStatus = policyStatus(paid?.enabled, paidBlocked, t)
  const groups: DatabaseAdPolicyGroup[] = [
    {
      id: 'paid_entry',
      label: t(['买量激励', 'Paid-entry rewards']),
      status: paidStatus,
      description:
        paidStatus?.tone === 'disabled' ? t(paidInactive) : undefined,
      fields: policyFields(paid, paidSettings, '/paid_entry', t),
    },
    {
      id: 'rewarded',
      label: t(['激励广告', 'Rewarded ads']),
      status: policyStatus(
        rewarded?.enabled,
        rewardUnitMissing ? noAdUnit : undefined,
        t
      ),
      fields: policyFields(rewarded, rewardedSettings, '/rewarded', t),
    },
    {
      id: 'interstitial',
      label: t(['插屏广告', 'Interstitial ads']),
      status: policyStatus(
        interstitial?.enabled,
        interstitialUnitMissing ? noAdUnit : undefined,
        t
      ),
      fields: policyFields(
        interstitial,
        interstitialSettings,
        '/interstitial',
        t
      ),
    },
  ]

  const pages = asObject(policy.pages)
  if (pages) {
    for (const [page, label] of Object.entries(pageNames)) {
      const overrides = asObject(pages[page])
      if (!overrides) continue
      const pointer = '/pages/' + page
      groups.push({
        id: 'page_' + page,
        label: t(label),
        fields: [
          ...policyFields(
            overrides.paid_entry,
            pagePaidSettings,
            pointer + '/paid_entry',
            t
          ),
          ...policyFields(
            overrides.interstitial,
            pageInterstitialSettings,
            pointer + '/interstitial',
            t
          ),
          ...policyFields(
            overrides,
            [
              [
                'priority',
                ['同时可播放时优先展示', 'Priority when both ads are ready'],
                [
                  '两类广告同时满足自动播放条件时使用。',
                  'Applies when both ad types are eligible for automatic display.',
                ],
                priorityValue,
              ],
            ],
            pointer,
            t
          ),
        ],
      })
    }
  }

  const visible = groups.filter(group => group.fields.length > 0)
  if (!visible.length) return []
  if (
    typeof policy.disabled_version === 'string' ||
    policy.disabled_version === null
  )
    visible.push({
      id: 'version',
      label: t(['版本限制', 'Version restriction']),
      fields: [
        {
          path: '/disabled_version',
          label: t(['停用广告的版本', 'Version with ads disabled']),
          value: policy.disabled_version || t(unset),
          description: t([
            '检查前端版本号时，如精确匹配则关闭本行对应的广告类型。',
            'When the client version is checked, an exact match disables the ad type in this row.',
          ]),
        },
      ],
    })
  return visible
}
