<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import * as ssh from '@/api/ssh'
import AppButton from '@/components/ui/AppButton.vue'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import AppDialog from '@/components/ui/AppDialog.vue'
import AppEmptyState from '@/components/ui/AppEmptyState.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppSwitch from '@/components/ui/AppSwitch.vue'
import IconButton from '@/components/ui/IconButton.vue'
import { toast } from '@/composables/useToast'
import { fileIcon } from '@/constants/files'
import { translateNativeMessage } from '@/i18n/native'
import type { RemoteTrashEntry } from '@/types/ssh'
import { formatDateTime } from '@/utils/time'

const props = defineProps<{
  sessionId: string
  enabled?: boolean
  trashDirectory?: string
}>()
const emit = defineEmits<{
  close: []
  restored: [result: { sessionId: string; paths: string[] }]
  configure: [options: { enabled: boolean; directory: string }]
}>()
const { t } = useI18n()
const settingsId = useId()
const locationId = useId()
const locationHelpId = useId()
const state = reactive({
  entries: [] as RemoteTrashEntry[],
  selected: new Set<string>(),
  conflicts: new Set<string>(),
  loading: false,
  loadFailed: false,
  restoring: false,
  progress: { done: 0, total: 0, currentId: '' },
  settingsOpen: false,
  enabled: false,
  directory: '',
})
let generation = 0

const rows = computed(() =>
  state.entries.map(entry => ({
    entry,
    icon: fileIcon(entry.name, entry.kind),
    time: entry.trashedAt ? formatDateTime(entry.trashedAt) : '—',
  }))
)
const allSelected = computed(
  () => Boolean(rows.value.length) && state.selected.size === rows.value.length
)
const location = computed(() => state.directory.trim())
const invalidLocation = computed(() => {
  const path = location.value
  return (
    Boolean(path) &&
    (!path.startsWith('/') ||
      !/[^/]/u.test(path) ||
      path.split('/').includes('..') ||
      /[\u0000\r\n]/u.test(path))
  )
})
const settingsChanged = computed(
  () =>
    state.enabled !== Boolean(props.enabled) ||
    location.value !== (props.trashDirectory ?? '')
)

/** 原地读取回收站列表并保留有效选择；切换连接或回收站目录时清除旧数据。 */
async function refresh(reset = false): Promise<void> {
  const ticket = ++generation
  state.loading = true
  state.loadFailed = false
  if (reset) {
    state.entries = []
    state.selected.clear()
    state.conflicts.clear()
    state.restoring = false
  }
  try {
    const entries = await ssh.listTrash(props.sessionId, props.trashDirectory)
    if (ticket !== generation) return
    state.entries = entries.slice().sort((a, b) => b.trashedAt - a.trashedAt)
    const available = new Set(entries.map(entry => entry.id))
    for (const id of state.selected)
      if (!available.has(id)) state.selected.delete(id)
    for (const id of state.conflicts)
      if (!available.has(id)) state.conflicts.delete(id)
  } catch (error) {
    if (ticket !== generation) return
    state.loadFailed = true
    toast.error({
      title: t('读取远程回收站失败'),
      description: translateNativeMessage(ssh.errorMessage(error)),
    })
  } finally {
    if (ticket === generation) state.loading = false
  }
}

watch(
  [() => props.sessionId, () => props.trashDirectory],
  () => void refresh(true),
  { immediate: true }
)
watch(
  [() => props.sessionId, () => props.enabled, () => props.trashDirectory],
  () => {
    state.enabled = Boolean(props.enabled)
    state.directory = props.trashDirectory ?? ''
  },
  { immediate: true }
)
onBeforeUnmount(() => {
  generation++
})

/** 修改选择不触发网络请求，已冲突的项目仍可在处理原位置后重试。 */
function selectItem(id: string, selected: boolean): void {
  if (selected) state.selected.add(id)
  else state.selected.delete(id)
}

/** 全选只作用于当前回收站列表。 */
function selectAll(selected: boolean): void {
  state.selected = new Set(selected ? state.entries.map(entry => entry.id) : [])
}

/** 恢复时锁定会话与项目顺序，单项失败不影响后续项目，不覆盖已有路径。 */
async function restore(ids: ReadonlySet<string>): Promise<void> {
  if (state.loading || state.restoring || state.loadFailed) return
  const items = state.entries.filter(entry => ids.has(entry.id))
  if (!items.length) return
  const ticket = generation
  const { sessionId, trashDirectory } = props
  const paths: string[] = []
  const failures: string[] = []
  state.restoring = true
  state.progress = { done: 0, total: items.length, currentId: '' }
  try {
    for (const item of items) {
      if (ticket !== generation) break
      state.progress.currentId = item.id
      state.conflicts.delete(item.id)
      try {
        paths.push(await ssh.restoreTrash(sessionId, item.id, trashDirectory))
        if (ticket !== generation) break
        state.entries = state.entries.filter(entry => entry.id !== item.id)
        state.selected.delete(item.id)
      } catch (error) {
        if (ticket !== generation) break
        if (ssh.isAppError(error) && error.kind === 'conflict')
          state.conflicts.add(item.id)
        else
          failures.push(
            `${item.originalPath}: ${translateNativeMessage(ssh.errorMessage(error))}`
          )
      }
      state.progress.done++
    }
    if (ticket !== generation) return
    if (paths.length) {
      toast.success(t('已恢复 {count} 个回收站项目', { count: paths.length }))
      emit('restored', { sessionId, paths })
    }
    if (failures.length)
      toast.error({
        title: t('恢复回收站项目失败'),
        description: failures.join('\n'),
      })
  } finally {
    if (ticket === generation) state.restoring = false
  }
}

/** 提交当前连接的回收站偏好，清空自定义路径即使用服务器初始目录。 */
function saveSettings(): void {
  if (invalidLocation.value || !settingsChanged.value || state.restoring) return
  emit('configure', { enabled: state.enabled, directory: location.value })
  state.settingsOpen = false
}
</script>

<template>
  <AppDialog
    :title="t('远程回收站')"
    :description="t('将回收站中的项目恢复到删除前的位置。')"
    wide
    trap-focus
    @close="!state.restoring && emit('close')"
  >
    <div class="space-y-3">
      <div class="border-line-soft bg-card rounded-lg border">
        <button
          type="button"
          class="text-txt-2 hover:bg-hover focus-visible:ring-accent flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs focus-visible:ring-1 focus-visible:outline-none"
          :aria-controls="settingsId"
          :aria-expanded="state.settingsOpen"
          :disabled="state.restoring"
          @click="state.settingsOpen = !state.settingsOpen"
        >
          <AppIcon
            name="lucide:settings-2"
            :size="14"
          />
          {{ t('回收站设置') }}
          <span class="text-txt-3 ml-auto min-w-0 truncate text-[11px]">
            {{ props.enabled ? t('删除时移入回收站') : t('仅手动移入回收站') }}
          </span>
          <AppIcon
            :name="
              state.settingsOpen ? 'lucide:chevron-up' : 'lucide:chevron-down'
            "
            :size="14"
          />
        </button>
        <form
          v-if="state.settingsOpen"
          :id="settingsId"
          class="border-line-soft flex flex-col gap-3 border-t px-3 py-3"
          @submit.prevent="saveSettings"
        >
          <AppSwitch
            v-model="state.enabled"
            :label="t('删除时移入回收站')"
            :description="t('启用后，普通删除可从回收站恢复。')"
            :disabled="state.restoring"
          />
          <div class="space-y-1">
            <label
              :for="locationId"
              class="text-txt-2 text-xs"
              >{{ t('回收站目录') }}</label
            >
            <AppInput
              :id="locationId"
              v-model="state.directory"
              :placeholder="t('留空使用默认位置')"
              autocomplete="off"
              :spellcheck="false"
              monospace
              :aria-invalid="invalidLocation || undefined"
              :aria-describedby="locationHelpId"
              :disabled="state.restoring"
            />
            <p
              :id="locationHelpId"
              class="text-txt-3 text-[11px] leading-relaxed"
            >
              {{
                invalidLocation
                  ? t('请输入非根目录的远端绝对路径，或留空使用默认位置。')
                  : t(
                      '留空使用默认位置。修改目录不会迁移已有项目，切回原目录即可查看。'
                    )
              }}
            </p>
          </div>
          <div class="flex justify-end">
            <AppButton
              size="sm"
              type="submit"
              :disabled="invalidLocation || !settingsChanged || state.restoring"
              >{{ t('保存设置') }}</AppButton
            >
          </div>
        </form>
      </div>

      <div :aria-busy="state.loading || state.restoring">
        <div
          v-if="state.loading"
          class="text-txt-3 flex h-36 items-center justify-center gap-2 text-xs"
          role="status"
        >
          <AppIcon
            name="lucide:loader-circle"
            :size="16"
            class="text-accent motion-safe:animate-spin"
            aria-hidden="true"
          />
          {{ t('正在读取远程回收站…') }}
        </div>
        <AppEmptyState
          v-else-if="state.loadFailed"
          icon="lucide:circle-alert"
          :title="t('回收站暂不可用')"
          compact
        >
          <AppButton
            size="sm"
            @click="refresh()"
            >{{ t('重试') }}</AppButton
          >
        </AppEmptyState>
        <AppEmptyState
          v-else-if="!rows.length"
          icon="lucide:trash-2"
          :title="t('回收站为空')"
          compact
        >
          <AppButton
            size="sm"
            @click="refresh()"
            >{{ t('刷新') }}</AppButton
          >
        </AppEmptyState>
        <div
          v-else
          class="border-line-soft overflow-hidden rounded-lg border"
        >
          <div
            class="border-line-soft bg-card flex items-center justify-between border-b px-3 py-1.5"
          >
            <AppCheckbox
              :model-value="allSelected"
              :label="t('全选')"
              :disabled="state.restoring"
              @update:model-value="selectAll"
            />
            <IconButton
              icon="lucide:rotate-cw"
              :size="14"
              :title="t('刷新')"
              :disabled="state.restoring"
              @click="refresh()"
            />
          </div>
          <ul class="divide-line-soft divide-y">
            <li
              v-for="{ entry, icon, time } in rows"
              :key="entry.id"
              class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5 px-3 py-2.5"
              :class="{ 'bg-accent/8': state.selected.has(entry.id) }"
            >
              <AppCheckbox
                :model-value="state.selected.has(entry.id)"
                :label="t('选择 {value0}', { value0: entry.name })"
                :disabled="state.restoring"
                hide-label
                @update:model-value="selectItem(entry.id, $event)"
              />
              <div class="min-w-0">
                <div class="flex min-w-0 items-center gap-2">
                  <AppIcon
                    :name="icon.icon"
                    :size="16"
                    :class="icon.tone"
                    aria-hidden="true"
                  />
                  <span
                    class="text-txt truncate text-xs font-medium"
                    :title="entry.name"
                    >{{ entry.name }}</span
                  >
                </div>
                <p
                  class="text-txt-3 mt-1 truncate font-mono text-[11px]"
                  :title="entry.originalPath"
                >
                  {{ entry.originalPath }}
                </p>
                <div
                  class="text-txt-4 mt-1 flex flex-wrap items-center gap-x-2 text-[11px]"
                >
                  <span>{{ t('删除时间 {value0}', { value0: time }) }}</span>
                  <span
                    v-if="state.conflicts.has(entry.id)"
                    class="text-amber"
                    role="status"
                    >{{ t('原位置已有同名项目，移开后可重试。') }}</span
                  >
                </div>
              </div>
              <IconButton
                :icon="
                  state.restoring && state.progress.currentId === entry.id
                    ? 'lucide:loader-circle'
                    : 'lucide:undo-2'
                "
                :title="t('恢复 {value0}', { value0: entry.name })"
                :disabled="state.restoring"
                :class="{
                  'motion-safe:[&_svg]:animate-spin':
                    state.restoring && state.progress.currentId === entry.id,
                }"
                @click="restore(new Set([entry.id]))"
              />
            </li>
          </ul>
        </div>
      </div>
    </div>
    <template #footer>
      <span
        class="text-txt-3 min-w-0 flex-1 truncate text-[11px]"
        role="status"
      >
        {{
          state.restoring
            ? t('正在恢复 {done} / {total} 项', state.progress)
            : t('files.selectedCount', { count: state.selected.size })
        }}
      </span>
      <AppButton
        size="sm"
        :disabled="state.restoring"
        @click="emit('close')"
        >{{ t('关闭') }}</AppButton
      >
      <AppButton
        size="sm"
        variant="primary"
        :disabled="
          state.loading ||
          state.restoring ||
          state.loadFailed ||
          !state.selected.size
        "
        @click="restore(state.selected)"
      >
        <AppIcon
          v-if="state.restoring"
          name="lucide:loader-circle"
          :size="13"
          class="motion-safe:animate-spin"
          aria-hidden="true"
        />
        {{ t('恢复所选') }}
      </AppButton>
    </template>
  </AppDialog>
</template>
