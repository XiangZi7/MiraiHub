<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppSegmentGroup from '@/components/ui/AppSegmentGroup.vue'
import AppSelect from '@/components/ui/AppSelect.vue'
import AppSlider from '@/components/ui/AppSlider.vue'
import AppSwitch from '@/components/ui/AppSwitch.vue'
import { DEFAULT_SETTINGS } from '@/types/settings'
import type {
  EditableSettingField,
  SettingField,
  SettingKey,
  SettingValue,
  SettingsPage,
  SettingsValues,
} from '@/types/settings'
import { IS_TAURI } from '@/utils/window'
import { builtinSkin } from '@/utils/skin-registry'
import { skinRuntime } from '@/utils/skin-state'
import ScaleControl from '@/pages/settings/components/scale-control.vue'
import ShortcutRecorder from '@/pages/settings/components/shortcut-recorder.vue'
import AppUpdateStatus from '@/pages/settings/components/app-update-status.vue'
import ThemePreview from '@/pages/settings/components/theme-preview.vue'

const { t } = useI18n()

const props = withDefaults(
  defineProps<{
    page: SettingsPage
    values: SettingsValues
    /** 校验失败的项及原因 */
    errors?: Partial<Record<SettingKey, string>>
    /** 关于页等展示项的运行时取值，按 field.id 覆盖 */
    runtimeValues?: Record<string, string>
  }>(),
  {
    errors: () => ({}),
    runtimeValues: () => ({}),
  }
)

const emit = defineEmits<{
  update: [key: SettingKey, value: SettingValue]
}>()

/** 暮光外观选项复用皮肤目录中的明暗壁纸，重新加载皮肤后同步缩略图。 */
const modePreview = computed(() => {
  const skin = builtinSkin('twilight')
  return {
    '--mode-light':
      skin?.lightBackground && `url(${JSON.stringify(skin.lightBackground)})`,
    '--mode-dark':
      skin?.background && `url(${JSON.stringify(skin.background)})`,
  }
})

/** 仅在选择自定义转发时展示地址，切换线路时保留原有草稿。 */
const visibleGroups = computed(() => {
  const groups = props.page.groups
  if (props.page.id !== 'about' || props.values.updateSource === 'custom')
    return groups
  return groups.map(group => ({
    ...group,
    fields: group.fields.filter(
      field =>
        field.control === 'display' || field.key !== 'updateDownloadProxy'
    ),
  }))
})

function stringValue(key: SettingKey): string {
  const value = props.values[key]
  return typeof value === 'string' ? value : ''
}

function booleanValue(key: SettingKey): boolean {
  return props.values[key] === true
}

function defaultString(key: SettingKey): string {
  const value = DEFAULT_SETTINGS[key]
  return typeof value === 'string' ? value : ''
}

/** 依赖的开关关闭时整行禁用，避免出现"最小化到托盘"却没有托盘的组合。 */
function isDisabled(field: SettingField): boolean {
  return (
    field.control !== 'display' &&
    Boolean(field.dependsOn) &&
    !booleanValue(field.dependsOn!)
  )
}

function updateText(field: EditableSettingField, event: Event): void {
  emit('update', field.key, (event.target as HTMLInputElement).value)
}

function controlWidth(size: EditableSettingField['size']): string {
  switch (size) {
    case 'lg':
      return 'w-52'
    case 'md':
      return 'w-28'
    default:
      return 'w-20'
  }
}

async function browseDirectory(field: EditableSettingField): Promise<void> {
  if (!IS_TAURI) return

  const selected = await openDialog({
    directory: true,
    multiple: false,
    title: field.label,
    defaultPath: stringValue(field.key) || undefined,
  })
  if (typeof selected === 'string') emit('update', field.key, selected)
}

function displayValue(field: SettingField): string {
  if (field.control !== 'display') return ''
  return (field.id && props.runtimeValues[field.id]) || field.displayValue
}
</script>

<template>
  <section
    class="settings-page flex min-h-0 flex-1 flex-col"
    :data-category="page.id"
    :aria-label="page.title"
  >
    <!-- 暮光在窗口标题栏展示当前分类，正文直接从设置内容开始。 -->
    <header
      v-if="skinRuntime.layout !== 'twilight'"
      class="settings-page-header"
    >
      <h2 class="text-txt text-[12.5px] font-semibold">
        {{ page.title }}
      </h2>
      <p
        v-if="page.description"
        class="text-txt-4 mt-0.5 text-[10.5px]"
      >
        {{ page.description }}
      </p>
    </header>

    <div class="settings-groups scroll-thin min-h-0 flex-1 overflow-y-auto">
      <!-- 暮光外观预览：使用实际草稿渲染工作区缩略图。 -->
      <ThemePreview
        v-if="skinRuntime.layout === 'twilight' && page.id === 'appearance'"
        :values="values"
      />
      <!-- 关于页面：显示真实的版本与更新状态。 -->
      <AppUpdateStatus
        v-if="page.id === 'about'"
        :current-version="runtimeValues.version"
      />
      <section
        v-for="group in visibleGroups"
        :key="group.title"
        class="settings-group"
      >
        <h3 class="settings-group-title">
          {{ group.title }}
        </h3>

        <div class="settings-rows">
          <div
            v-for="field in group.fields"
            :key="field.label"
            :class="[
              'settings-row',
              field.control === 'display' && 'settings-row-info',
              isDisabled(field) && 'settings-row-disabled',
            ]"
          >
            <div class="min-w-0 flex-1 pr-4">
              <p class="text-txt text-[11.5px] leading-4">
                {{ field.label }}
              </p>
              <p
                v-if="field.description"
                class="text-txt-4 mt-0.5 text-[10px] leading-3.5"
              >
                {{ field.description }}
              </p>
              <p
                v-if="field.control !== 'display' && errors[field.key]"
                class="text-danger mt-0.5 text-[10px] leading-3.5"
                role="alert"
              >
                {{ errors[field.key] }}
              </p>
            </div>

            <template v-if="field.control === 'display'">
              <span class="text-txt-2 text-right font-mono text-[11px]">{{
                displayValue(field)
              }}</span>
            </template>

            <template v-else>
              <AppSwitch
                v-if="field.control === 'switch'"
                :model-value="booleanValue(field.key)"
                :label="field.label"
                :disabled="isDisabled(field)"
                hide-label
                @update:model-value="emit('update', field.key, $event)"
              />

              <!-- 暮光模式缩略图和时间格式分段按钮：与下拉框共用选项和保存流程。 -->
              <AppSegmentGroup
                v-else-if="
                  skinRuntime.layout === 'twilight' &&
                  (field.key === 'colorMode' || field.key === 'timeFormat')
                "
                :static="field.key === 'colorMode'"
                role="group"
                :aria-label="field.label"
                :class="
                  field.key === 'colorMode'
                    ? 'settings-modes flex w-full justify-center gap-6 py-2'
                    : 'settings-segments'
                "
                :style="field.key === 'colorMode' ? modePreview : undefined"
              >
                <button
                  v-for="option in field.options"
                  :key="option.value"
                  type="button"
                  :aria-pressed="option.value === values[field.key]"
                  :value="option.value"
                  class="flex min-w-0 cursor-pointer flex-col items-center gap-2 text-xs"
                  @click="emit('update', field.key, option.value)"
                >
                  <span
                    v-if="field.key === 'colorMode'"
                    class="settings-mode-window"
                    aria-hidden="true"
                  >
                    <span
                      v-if="option.value !== 'dark'"
                      class="mode-light"
                    />
                    <span
                      v-if="option.value !== 'light'"
                      class="mode-dark"
                    />
                  </span>
                  {{ option.label }}
                </button>
              </AppSegmentGroup>

              <!-- 设置选项选择：在当前值和候选项中显示图标。 -->
              <AppSelect
                :icon="field.icon"
                v-else-if="field.control === 'select'"
                :model-value="stringValue(field.key)"
                :label="field.label"
                :options="field.options ?? []"
                :disabled="isDisabled(field)"
                hide-label
                compact
                :class="['shrink-0', controlWidth(field.size)]"
                @update:model-value="emit('update', field.key, $event)"
              />

              <ScaleControl
                v-else-if="field.control === 'scale'"
                :model-value="stringValue(field.key)"
                :label="field.label"
                @update:model-value="emit('update', field.key, $event)"
              />

              <AppSlider
                v-else-if="field.control === 'slider'"
                class="settings-slider"
                :label="field.label"
                :min="field.range?.min ?? 0"
                :max="field.range?.max ?? 100"
                :unit="field.unit"
                :disabled="isDisabled(field)"
                :model-value="Number(stringValue(field.key))"
                hide-label
                @update:model-value="emit('update', field.key, String($event))"
              />

              <ShortcutRecorder
                v-else-if="field.control === 'shortcut'"
                :model-value="stringValue(field.key)"
                :label="field.label"
                :default-value="defaultString(field.key)"
                :disabled="isDisabled(field)"
                @update:model-value="emit('update', field.key, $event)"
              />

              <div
                v-else-if="field.control === 'directory'"
                class="flex shrink-0 items-center gap-1"
              >
                <input
                  :value="stringValue(field.key)"
                  :aria-label="field.label"
                  :placeholder="field.placeholder"
                  :class="['settings-input', controlWidth(field.size)]"
                  :disabled="isDisabled(field)"
                  spellcheck="false"
                  @input="updateText(field, $event)"
                />
                <button
                  v-if="stringValue(field.key)"
                  type="button"
                  class="icon-btn size-6"
                  :title="t('清除')"
                  :aria-label="t('清除目录')"
                  @click="emit('update', field.key, '')"
                >
                  <AppIcon
                    name="lucide:x"
                    :size="12"
                  />
                </button>
                <button
                  type="button"
                  class="icon-btn size-6 disabled:pointer-events-none disabled:opacity-35"
                  :title="t('选择目录')"
                  :aria-label="t('选择目录')"
                  :disabled="!IS_TAURI || isDisabled(field)"
                  @click="browseDirectory(field)"
                >
                  <AppIcon
                    name="lucide:folder-open"
                    :size="13"
                  />
                </button>
              </div>

              <input
                v-else
                :value="stringValue(field.key)"
                :aria-label="field.label"
                :aria-invalid="Boolean(errors[field.key]) || undefined"
                :placeholder="field.placeholder"
                :inputmode="field.inputmode ?? 'text'"
                :class="[
                  'settings-input',
                  controlWidth(field.size),
                  errors[field.key] && 'settings-input-invalid',
                ]"
                :disabled="isDisabled(field)"
                spellcheck="false"
                @input="updateText(field, $event)"
              />
            </template>
          </div>
        </div>
      </section>
    </div>
  </section>
</template>

<style scoped>
.settings-page-header {
  display: flex;
  min-height: 52px;
  flex-shrink: 0;
  flex-direction: column;
  justify-content: center;
  border-bottom: 1px solid var(--color-line-soft);
  background: color-mix(in oklch, var(--color-card) 26%, transparent);
  padding: 8px 18px;
}

.settings-group {
  padding: 10px 18px 14px;
}

.settings-group + .settings-group {
  border-top: 1px solid var(--color-line-soft);
}

.settings-group-title {
  margin-bottom: 4px;
  padding: 0 2px;
  color: var(--color-txt-4);
  font-size: 9.5px;
  font-weight: 650;
  letter-spacing: 0.09em;
  text-transform: uppercase;
}

.settings-rows {
  overflow: hidden;
  border: 1px solid var(--color-line-soft);
  border-radius: 9px;
  background: color-mix(in oklch, var(--color-card) 55%, transparent);
  box-shadow: var(--shadow-card);
}

.settings-row {
  display: flex;
  min-height: 42px;
  align-items: center;
  justify-content: space-between;
  padding: 7px 12px;
  transition: opacity 150ms ease;
}

.settings-row + .settings-row {
  border-top: 1px solid var(--color-line-soft);
}

.settings-row.settings-row-info {
  min-height: 40px;
}

.settings-row-disabled {
  opacity: 0.45;
}

.settings-input {
  height: 28px;
  flex-shrink: 0;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: color-mix(in oklch, var(--color-panel) 82%, transparent);
  padding: 0 9px;
  color: var(--color-txt);
  font-size: 11px;
  outline: none;
  transition:
    border-color 150ms ease,
    box-shadow 150ms ease;
}

.settings-input::placeholder {
  color: var(--color-txt-4);
}

.settings-input:focus-visible {
  border-color: color-mix(in oklch, var(--color-violet) 62%, white 8%);
  box-shadow: 0 0 0 3px
    color-mix(in oklch, var(--color-violet) 12%, transparent);
}

.settings-input:disabled {
  pointer-events: none;
}

.settings-input-invalid,
.settings-input-invalid:focus-visible {
  border-color: color-mix(in oklch, var(--color-danger) 70%, transparent);
  box-shadow: 0 0 0 3px
    color-mix(in oklch, var(--color-danger) 12%, transparent);
}

.settings-slider {
  width: 190px;
  flex-shrink: 0;
}

@container settings (max-width: 560px) {
  .settings-row {
    flex-wrap: wrap;
    gap: 8px;
  }
  .settings-row:not(.settings-row-info) > div:first-child {
    flex-basis: 100%;
  }
  .settings-slider {
    width: 100%;
  }
  .settings-page-header,
  .settings-group {
    padding-right: 10px;
    padding-left: 10px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .settings-row,
  .settings-input {
    transition: none;
  }
}
</style>
