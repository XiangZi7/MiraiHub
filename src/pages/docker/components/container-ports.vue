<script setup lang="ts">
import { computed } from 'vue'
import AppIcon from '@/components/ui/AppIcon.vue'

const props = defineProps<{ ports: string }>()

/** 按引擎的映射格式合并双栈监听，保留每个原始地址供悬停查看。 */
const chips = computed(() => {
  const chips = new Map<
    string,
    {
      label: string
      scope: 'mapped' | 'local' | 'internal'
      addresses: string[]
    }
  >()
  for (const raw of props.ports.split(/,\s*/).filter(Boolean)) {
    const match = /^(?:(\[.+\]|[^:]+):)?(\d+)->(.+)$/.exec(raw)
    const host = match?.[1]
    const scope = !match
      ? 'internal'
      : host === '[::1]' || host?.startsWith('127.')
        ? 'local'
        : 'mapped'
    const label = match ? `${match[2]} → ${match[3]}` : raw
    const key = `${scope}:${label}`
    const existing = chips.get(key)
    if (existing) existing.addresses.push(raw)
    else chips.set(key, { label, scope, addresses: [raw] })
  }
  return Array.from(chips.values())
})
</script>

<template>
  <div
    v-if="chips.length"
    class="flex min-w-0 flex-wrap gap-1"
  >
    <!-- 映射端口、回环地址和未发布端口分别标识。 -->
    <span
      v-for="port in chips"
      :key="port.addresses[0]"
      :title="port.addresses.join('\n')"
      :data-scope="port.scope"
      class="port-chip"
    >
      <AppIcon
        v-if="port.scope !== 'internal'"
        :name="port.scope === 'local' ? 'lucide:lock' : 'lucide:globe'"
        :size="11"
      />
      {{ port.label }}
      <span
        v-if="
          port.addresses.some(a => a.startsWith('[')) &&
          port.addresses.some(a => /^\d+\./.test(a))
        "
        class="opacity-60"
        >· v4/v6</span
      >
    </span>
  </div>
  <span
    v-else
    class="text-txt-4"
    >—</span
  >
</template>

<style scoped>
.port-chip {
  display: inline-flex;
  align-items: center;
  min-height: 22px;
  gap: 4px;
  padding: 0 6px;
  border-radius: 6px;
  background: var(--fill-1);
  color: var(--label-3);
  font: 10.5px/14px var(--font-mono);
  overflow-wrap: anywhere;
}
.port-chip[data-scope='local'] {
  background: var(--fill-2);
  color: var(--label-2);
}
.port-chip[data-scope='mapped'] {
  background: color-mix(in srgb, var(--sys-orange) 12%, transparent);
  color: var(--sys-orange);
}
</style>
