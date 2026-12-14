<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppSegmentGroup from '@/components/ui/AppSegmentGroup.vue'
import SearchField from '@/components/ui/SearchField.vue'
import { useLocalizedSettings } from '@/composables/useLocalizedSettings'
import type { SettingsPageId } from '@/types/settings'
import { skinRuntime } from '@/utils/skin-state'

const { t } = useI18n()
const pages = useLocalizedSettings()
const query = ref('')

/** 按当前语言搜索设置分类、分组和选项，保持当前面板的草稿与选中状态。 */
const matches = computed(() => {
  const keyword = query.value.trim().toLocaleLowerCase()
  if (!keyword || skinRuntime.layout !== 'twilight') return pages.value
  return pages.value.filter(page =>
    [
      page.label,
      page.title,
      page.description,
      ...page.groups.flatMap(group => [
        group.title,
        ...group.fields.map(field => field.label),
      ]),
    ].some(text => text?.toLocaleLowerCase().includes(keyword))
  )
})

defineProps<{
  active: SettingsPageId
}>()
</script>

<template>
  <aside class="settings-sidebar scroll-thin">
    <!-- 暮光设置侧栏：搜索分类名称及其包含的选项。 -->
    <SearchField
      v-if="skinRuntime.layout === 'twilight'"
      v-model="query"
      class="settings-search mx-3 mb-2 h-7 shrink-0"
      icon="lucide:search"
      :placeholder="t('搜索设置')"
    />
    <AppSegmentGroup
      vertical-nav
      class="space-y-1 p-3"
      :aria-label="t('设置分类')"
    >
      <!-- 分类导航：保留窄窗口的图标提示和完整导航。 -->
      <RouterLink
        v-for="page in pages"
        :key="page.id"
        :data-category="page.id"
        :title="skinRuntime.layout === 'twilight' ? page.label : undefined"
        :aria-label="page.label"
        :to="{ name: 'settings', params: { section: page.id } }"
        :aria-current="active === page.id ? 'page' : undefined"
        :class="[
          'settings-nav-item',
          active === page.id && 'settings-nav-item-active',
          !matches.includes(page) && 'settings-nav-filtered',
        ]"
      >
        <!-- 设置分类图标：同时用于收窄后的单图标导航。 -->
        <AppIcon
          :name="page.icon"
          :size="14"
          class="settings-tile shrink-0"
        />
        <span>{{ page.label }}</span>
      </RouterLink>
      <p
        v-if="!matches.length"
        class="settings-no-results text-txt-3 px-2 py-6 text-center text-xs"
        role="status"
      >
        {{ t('没有匹配项') }}
      </p>
    </AppSegmentGroup>
  </aside>
</template>

<style scoped>
.settings-sidebar {
  overflow-y: auto;
  width: 25%;
  min-width: 100px;
  max-width: 174px;
  flex-shrink: 0;
  border-right: 1px solid var(--color-line-soft);
  background: color-mix(in oklch, var(--color-panel) 50%, transparent);
}

.settings-nav-item {
  display: flex;
  width: 100%;
  height: 32px;
  cursor: pointer;
  align-items: center;
  gap: 9px;
  border-radius: 6px;
  padding: 0 10px;
  color: var(--color-txt-3);
  font-size: 11.5px;
  text-align: left;
  transition:
    color 150ms ease,
    background-color 150ms ease;
}

.settings-nav-item:hover,
.settings-nav-item:focus-visible {
  background: var(--color-hover);
  color: var(--color-txt-2);
  outline: none;
}

.settings-nav-item-active {
  background: color-mix(in oklch, var(--color-violet) 15%, var(--color-raised));
  color: var(--color-txt);
}

.settings-nav-item-active svg {
  color: var(--color-violet);
}

@media (prefers-reduced-motion: reduce) {
  .settings-nav-item {
    transition: none;
  }
}
</style>
