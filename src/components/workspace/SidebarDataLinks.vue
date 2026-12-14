<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '@/components/ui/AppIcon.vue'
import type { WorkspaceViewTab } from '@/composables/useDatabaseWorkspaceTabs'
import { useDockerFilters } from '@/pages/docker/use-docker-filters'

const props = defineProps<{
  active: 'databases' | 'docker'
  viewTabs?: readonly WorkspaceViewTab[]
  activeViewId?: string
}>()
const emit = defineEmits<{ selectViewTab: [id: string] }>()
const { t } = useI18n()
const docker = useDockerFilters()
const filters = [
  ['all', 'lucide:boxes', '全部容器', 'var(--accent)'],
  ['running', 'lucide:play', '运行中', 'var(--sys-green)'],
  ['issues', 'lucide:triangle-alert', '需关注', 'var(--sys-orange)'],
  ['stopped', 'lucide:circle-stop', '已停止', 'var(--label-3)'],
] as const

// 直接使用已打开表的完整标签 ID，不从显示名推断连接或库名。
const tables = computed(() =>
  props.viewTabs?.flatMap(tab =>
    tab.table
      ? [{ id: tab.id, connection: tab.connection.name, ...tab.table }]
      : []
  )
)

/** 切换状态时退出 Compose 项目筛选。 */
function selectStatus(status: typeof docker.statusFilter): void {
  docker.statusFilter = status
  docker.project = null
}

/** 再次选择同一项目时回到全部容器，空字符串代表独立容器。 */
function selectProject(key: string): void {
  docker.project = docker.project === key ? null : key
  docker.statusFilter = 'all'
}
</script>

<template>
  <section v-if="active === 'databases' && tables?.length">
    <h3 class="group-label">{{ t('最近打开') }}</h3>
    <button
      v-for="table in tables"
      :key="table.id"
      type="button"
      class="data-link"
      :title="`${table.connection} · ${table.schema}.${table.name}`"
      :aria-current="activeViewId === table.id ? 'true' : undefined"
      @click="emit('selectViewTab', table.id)"
    >
      <AppIcon
        name="lucide:table-2"
        :size="16"
      />
      <span class="min-w-0 flex-1 truncate">{{ table.name }}</span>
      <span class="max-w-2/5 truncate text-[10px]">{{ table.schema }}</span>
    </button>
  </section>
  <section v-else-if="active === 'docker' && docker.activeHostId">
    <h3 class="group-label">{{ t('筛选') }}</h3>
    <button
      v-for="[key, icon, label, color] in filters"
      :key="key"
      type="button"
      class="data-link"
      :aria-pressed="docker.project === null && docker.statusFilter === key"
      @click="selectStatus(key)"
    >
      <AppIcon
        :name="icon"
        :size="16"
        :style="{ color }"
      />
      <span class="min-w-0 flex-1 truncate">{{ t(label) }}</span>
      <span>{{ docker.counts[key] }}</span>
    </button>
    <h3
      v-if="docker.projects.length"
      class="group-label"
    >
      {{ t('Compose 项目') }}
    </h3>
    <button
      v-for="project in docker.projects"
      :key="project.key"
      type="button"
      class="data-link"
      :aria-pressed="docker.project === project.key"
      @click="selectProject(project.key)"
    >
      <AppIcon
        :name="project.key ? 'lucide:layers' : 'lucide:boxes'"
        :size="16"
        :style="!project.key ? { color: 'var(--label-2)' } : undefined"
      />
      <span class="min-w-0 flex-1 truncate">{{
        project.key || t('独立容器')
      }}</span>
      <span>{{ project.count }}</span>
    </button>
  </section>
</template>

<style scoped>
.data-link {
  display: flex;
  width: 100%;
  height: 28px;
  align-items: center;
  gap: 8px;
  padding: 0 8px;
  border-radius: 7px;
  font-size: 13px;
  text-align: left;
  color: var(--label);
  transition: background-color 150ms;

  > svg {
    flex: none;
    color: var(--accent);
  }

  > span:last-child {
    color: var(--label-3);
    font-variant-numeric: tabular-nums;
  }

  &:hover {
    background: var(--fill-1);
  }

  &:is([aria-pressed='true'], [aria-current='true']) {
    background: var(--fill-2);
    box-shadow: inset 0 0 0 0.5px var(--sep);
  }
}
</style>
