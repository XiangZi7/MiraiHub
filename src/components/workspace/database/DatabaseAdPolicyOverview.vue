<script setup lang="ts">
import AppSwitch from '@/components/ui/AppSwitch.vue'
import type { DatabaseAdPolicyGroup } from '@/utils/database-ad-policy-overview'

defineProps<{
  groups: DatabaseAdPolicyGroup[]
  editable?: boolean
}>()

const emit = defineEmits<{
  toggle: [path: string, checked: boolean]
}>()

const statusClasses = {
  enabled: 'border-success/25 bg-success/8 text-success',
  disabled: 'border-line-soft bg-raised text-txt-3',
}
</script>

<template>
  <!-- 概览正文按广告场景展示当前配置、状态与字段说明。 -->
  <div
    class="scroll-thin bg-terminal min-h-0 min-w-0 flex-1 space-y-2 overflow-y-auto p-2 select-text"
  >
    <section
      v-for="group in groups"
      :key="group.id"
      :aria-label="group.label"
      class="border-line-soft bg-panel rounded-md border"
    >
      <header
        class="border-line-soft flex flex-wrap items-start justify-between gap-x-2 gap-y-1 border-b px-2.5 py-2"
      >
        <h3
          class="text-txt min-w-0 text-[13px] leading-5 font-semibold wrap-anywhere"
        >
          {{ group.label }}
        </h3>
        <span
          v-if="group.status"
          class="max-w-full rounded border px-1.5 text-[11px] leading-4 font-medium wrap-anywhere"
          :class="statusClasses[group.status.tone]"
        >
          {{ group.status.label }}
        </span>
        <p
          v-if="group.description"
          class="text-txt-3 basis-full text-xs leading-relaxed wrap-anywhere"
        >
          {{ group.description }}
        </p>
      </header>

      <dl class="divide-line-soft divide-y px-2.5">
        <div
          v-for="field in group.fields"
          :key="field.path"
          class="grid grid-cols-[minmax(0,1fr)_minmax(0,42%)] items-baseline gap-x-2 gap-y-0.5 py-1.5"
        >
          <dt class="text-txt text-xs leading-5 font-medium wrap-anywhere">
            {{ field.label }}
          </dt>
          <dd class="text-right">
            <div
              v-if="editable && field.checked !== undefined"
              class="inline-flex max-w-full flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 align-middle"
            >
              <span class="text-txt-2 text-[11px] leading-4 wrap-anywhere">
                {{ field.value }}
              </span>
              <AppSwitch
                :model-value="field.checked"
                :label="[group.label, field.label].join(' · ')"
                :description="field.switchDisabledReason"
                :disabled="!!field.switchDisabledReason"
                hide-label
                @update:model-value="emit('toggle', field.path, $event)"
              />
            </div>
            <span
              v-else
              class="inline-block max-w-full text-xs leading-4 font-medium wrap-anywhere"
              :class="
                field.tone
                  ? ['rounded border px-1.5', statusClasses[field.tone]]
                  : 'text-txt-2'
              "
            >
              {{ field.value }}
            </span>
          </dd>
          <dd
            v-if="field.description"
            class="text-txt-3 col-span-2 text-[11px] leading-relaxed wrap-anywhere whitespace-pre-line"
          >
            {{ field.description }}
          </dd>
          <dd
            v-if="
              editable &&
              field.checked !== undefined &&
              field.switchDisabledReason
            "
            class="text-amber col-span-2 text-[11px] leading-relaxed wrap-anywhere"
          >
            {{ field.switchDisabledReason }}
          </dd>
        </div>
      </dl>
    </section>
  </div>
</template>
