<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useVirtualList } from '@vueuse/core'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import SearchField from '@/components/ui/SearchField.vue'
import type { SshConfigTransferItem } from '@/types/ssh-config-transfer'

const { t } = useI18n()

const props = defineProps<{
  items: readonly SshConfigTransferItem[]
  disabled?: boolean
  loading?: boolean
}>()
const selectedIds = defineModel<string[]>({ required: true })

const query = shallowRef('')
const selected = computed(() => new Set(selectedIds.value))
const filtered = computed(() => {
  const term = query.value.trim().toLowerCase()
  if (!term) return props.items
  return props.items.filter(item =>
    [
      item.kind,
      item.name,
      item.group,
      `${item.username}@${item.host}:${item.port}`,
    ].some(value => value.toLowerCase().includes(term))
  )
})
// 单个备份最多有 5000 条连接，保持固定行高，仅渲染可见区域。
const rowHeight = 46
const { list, containerProps, wrapperProps, scrollTo } = useVirtualList(
  filtered,
  {
    itemHeight: rowHeight,
    overscan: 6,
  }
)
// 过滤后回到第一条，避免沿用长列表末尾的偏移。
watch(query, () => scrollTo(0))

// 筛选后全选或清空只影响匹配项，未显示的勾选状态保持不变。
const allSelected = computed({
  get: () =>
    filtered.value.length > 0 &&
    filtered.value.every(item => selected.value.has(item.id)),
  set: checked => {
    const next = new Set(selected.value)
    for (const item of filtered.value)
      if (checked) next.add(item.id)
      else next.delete(item.id)
    selectedIds.value = [...next]
  },
})

/** 单行复选框和键盘操作都保留其他连接的选择状态。 */
function setSelected(id: string, selected: boolean): void {
  const next = new Set(selectedIds.value)
  if (selected) next.add(id)
  else next.delete(id)
  selectedIds.value = [...next]
}

/** 标明连接或备份中实际配置的登录凭据，SSH Agent 无需保存密码或私钥。 */
function authLabel(item: SshConfigTransferItem): string {
  if (item.authType === 'agent') return 'SSH Agent'
  if (item.authType === 'privateKey')
    return item.hasCredentials ? t('已指定私钥') : t('未指定私钥')
  return item.hasCredentials ? t('已保存密码') : t('未保存密码')
}
</script>

<template>
  <div
    class="ssh-config-checklist border-line min-w-0 overflow-hidden rounded-[10px] border"
    :aria-busy="loading"
  >
    <div
      v-if="loading"
      role="status"
      class="text-txt-2 flex min-h-32 items-center justify-center gap-2 text-xs"
    >
      <AppIcon
        name="lucide:loader-circle"
        :size="16"
        class="motion-safe:animate-spin"
      />
      {{ t('读取中…') }}
    </div>
    <template v-else-if="items.length">
      <div
        class="ssh-config-checklist-header border-line-soft flex min-h-10 items-center justify-between gap-2 border-b px-3 py-1.5"
      >
        <AppCheckbox
          v-model="allSelected"
          :label="query.trim() ? t('全选匹配项') : t('全选')"
          :disabled="disabled || !filtered.length"
        />
        <span class="text-txt-2 mr-auto text-[11px] tabular-nums"
          >{{ selectedIds.length }} / {{ items.length }}</span
        >
        <SearchField
          v-model="query"
          icon="lucide:search"
          :placeholder="t('搜索协议、名称、地址或分组')"
          class="h-7 max-w-64 min-w-0 flex-1 px-2"
        />
      </div>

      <div
        v-show="filtered.length"
        v-bind="containerProps"
        class="scroll-thin ssh-config-checklist-items"
        :style="{ height: `${Math.min(6, filtered.length) * rowHeight}px` }"
      >
        <div v-bind="wrapperProps">
          <div
            v-for="{ data: item } in list"
            :key="item.id"
            class="ssh-config-checklist-row border-line-soft relative flex min-w-0 items-center gap-2.5 border-b px-3"
            :style="{ height: `${rowHeight}px` }"
            :title="`${item.name} · ${item.username}@${item.host}:${item.port}`"
          >
            <AppCheckbox
              :model-value="selected.has(item.id)"
              :label="
                t('选择 {value0}', {
                  value0: `${item.kind.toUpperCase()} · ${item.name} · ${authLabel(item)}`,
                })
              "
              hide-label
              :disabled="disabled"
              @update:model-value="setSelected(item.id, $event)"
            />
            <span
              class="bg-violet/10 text-violet w-9 shrink-0 rounded-md py-1 text-center font-mono text-[11px] font-medium"
            >
              {{ item.kind.toUpperCase() }}
            </span>
            <span class="min-w-0 flex-1">
              <span class="text-txt block truncate text-xs font-medium">{{
                item.name
              }}</span>
              <span
                class="text-txt-2 mt-0.5 block truncate font-mono text-[10.5px]"
                >{{ item.username }}@{{ item.host }}:{{ item.port }}</span
              >
            </span>
            <span
              v-if="item.group"
              class="bg-txt/5 text-txt-2 max-w-28 truncate rounded-full px-2 py-0.5 text-[10.5px]"
            >
              {{ item.group }}
            </span>
            <span
              class="w-28 shrink-0 text-right text-[11px]"
              :class="
                item.hasCredentials || item.authType === 'agent'
                  ? 'text-txt-2'
                  : 'text-amber'
              "
            >
              {{ authLabel(item) }}
            </span>
          </div>
        </div>
      </div>
      <p
        v-if="!filtered.length"
        class="text-txt-3 px-3 py-8 text-center text-xs"
      >
        {{ t('没有匹配的连接') }}
      </p>
    </template>
    <p
      v-else
      class="text-txt-3 px-3 py-8 text-center text-xs"
    >
      {{ t('没有可选择的 SSH 或 RDP 配置') }}
    </p>
  </div>
</template>

<style scoped>
.ssh-config-checklist {
  background: var(--group-bg, var(--color-card));
}

.ssh-config-checklist-header {
  background: var(--fill-1, var(--color-panel));
}

.ssh-config-checklist-items {
  max-height: clamp(138px, 100vh - 496px, 276px);
}

.ssh-config-checklist-row:hover {
  background: var(--color-hover);
}

/* 原生复选框覆盖整行，鼠标点名称或分组也能切换，并保留键盘交互。 */
.ssh-config-checklist-row :deep(.app-checkbox) {
  position: static;
}
</style>
