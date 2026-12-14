<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '@/components/ui/AppIcon.vue'
import type { DatabaseKind, DatabaseTableDetail } from '@/types/database'
import DdlCode from './ddl-code.vue'

const props = defineProps<{
  detail: DatabaseTableDetail
  kind?: DatabaseKind
  panel: 'columns' | 'indexes' | 'relations' | 'definition' | 'ddl'
}>()
const emit = defineEmits<{
  copy: [sql: string]
  query: [sql: string]
  reference: [table: { schema: string; name: string }]
}>()
const { t } = useI18n()
const lines = computed(() => props.detail.ddl.split('\n').length)

// 复合唯一索引不能推断其中某一列单独唯一。
const keys = computed(() => {
  const result = new Map<string, string>()
  for (const index of props.detail.indexes) {
    for (const name of index.columns) {
      if (index.unique && index.columns.length === 1 && !index.predicate)
        result.set(name, '唯一')
      else if (!result.has(name)) result.set(name, '索引')
    }
  }
  for (const column of props.detail.columns) {
    if (column.primaryKey || props.detail.primaryKey.includes(column.name))
      result.set(column.name, '主键')
  }
  return result
})
</script>

<template>
  <div
    :key="panel"
    class="metadata scroll-thin min-h-0 flex-1 overflow-auto p-5"
  >
    <div
      v-if="panel === 'columns'"
      class="metadata-card min-w-[760px]"
    >
      <table class="w-full border-collapse text-left">
        <thead>
          <tr>
            <th>#</th>
            <th>{{ t('名称') }}</th>
            <th>{{ t('类型') }}</th>
            <th>{{ t('可空') }}</th>
            <th>{{ t('默认值') }}</th>
            <th>{{ t('键') }}</th>
            <th>{{ t('注释') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="(column, i) in detail.columns"
            :key="column.name"
          >
            <td class="text-txt-3 w-10 text-[11px] tabular-nums">
              {{ i + 1 }}
            </td>
            <td class="text-txt font-mono font-medium">{{ column.name }}</td>
            <td>
              <code>{{ column.dataType }}</code>
            </td>
            <td>
              <AppIcon
                v-if="column.nullable"
                name="lucide:check"
                :size="14"
                class="text-success"
                :aria-label="t('是')"
              />
              <span
                v-else
                class="text-txt-4"
                >—</span
              >
            </td>
            <td class="font-mono text-[10.5px]">
              <span
                v-if="column.autoIncrement"
                class="text-txt-3"
                >AUTO_INCREMENT</span
              >
              <template v-else>{{
                column.defaultValue ?? (column.nullable ? 'NULL' : '—')
              }}</template>
            </td>
            <td>
              <span
                v-if="keys.has(column.name)"
                class="meta-pill"
                :data-key="keys.get(column.name)"
              >
                {{ t(keys.get(column.name)!) }}
              </span>
            </td>
            <td>{{ column.comment }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div
      v-else-if="panel === 'indexes' && detail.indexes.length"
      class="metadata-card"
    >
      <div
        v-for="index in detail.indexes"
        :key="index.name"
        class="meta-row"
        :data-key="index.primary ? '主键' : index.unique ? '唯一' : '索引'"
      >
        <span class="meta-icon"
          ><AppIcon
            name="lucide:key-round"
            :size="15"
        /></span>
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2">
            <strong
              class="text-txt truncate font-mono font-semibold"
              :title="index.name"
              >{{ index.name }}</strong
            >
            <span
              v-if="index.primary || index.unique"
              class="meta-pill"
              >{{ index.primary ? t('主键') : t('唯一') }}</span
            >
          </div>
          <div class="mt-1 flex flex-wrap gap-1">
            <code
              v-for="(column, i) in index.columns"
              :key="i"
              >{{ column }}</code
            >
          </div>
        </div>
        <span class="text-txt-3 text-[11px]">{{ index.indexType }}</span>
      </div>
    </div>
    <div
      v-else-if="panel === 'relations' && detail.foreignKeys.length"
      class="metadata-card"
    >
      <div
        v-for="fk in detail.foreignKeys"
        :key="fk.name"
        class="meta-row flex-wrap"
      >
        <span class="meta-icon"
          ><AppIcon
            name="lucide:link"
            :size="15"
        /></span>
        <div class="min-w-[min(220px,100%)] flex-1 font-mono">
          <strong class="text-txt font-semibold">{{ fk.name }}</strong>
          <div class="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px]">
            {{ fk.columns.join(', ') }}
            <AppIcon
              name="lucide:chevron-right"
              :size="11"
              class="text-txt-3"
            />
            <button
              type="button"
              class="text-accent text-left hover:underline"
              @click="
                emit('reference', {
                  schema: fk.referencedSchema || detail.schema,
                  name: fk.referencedTable,
                })
              "
            >
              {{
                fk.referencedSchema && fk.referencedSchema !== detail.schema
                  ? fk.referencedSchema + '.'
                  : ''
              }}{{ fk.referencedTable }}.{{ fk.referencedColumns.join(', ') }}
            </button>
          </div>
        </div>
        <span
          v-if="fk.deleteRule"
          class="meta-pill"
          >ON DELETE {{ fk.deleteRule }}</span
        >
        <span
          v-if="fk.updateRule"
          class="meta-pill"
          >ON UPDATE {{ fk.updateRule }}</span
        >
      </div>
    </div>
    <div
      v-else-if="panel === 'relations' || panel === 'indexes'"
      class="empty grid min-h-full place-content-center justify-items-center text-center"
    >
      <AppIcon
        :name="panel === 'relations' ? 'lucide:link' : 'lucide:key-round'"
        :size="24"
      />
      <strong class="text-txt mt-3.5 text-[13px] font-semibold">{{
        panel === 'relations' ? t('此表没有外键约束') : t('没有索引')
      }}</strong>
      <span
        v-if="panel === 'relations'"
        class="text-txt-3 mt-1"
        >{{ t('外键可以保证跨表引用的一致性。') }}</span
      >
    </div>
    <div
      v-else-if="detail.ddl"
      class="metadata-card"
    >
      <div
        class="ddl-toolbar flex min-h-10 flex-wrap items-center gap-2 pr-2 pl-4"
      >
        <strong class="font-semibold">{{
          detail.kind === 'table' ? t('建表语句') : 'DDL'
        }}</strong>
        <span class="text-txt-3 mr-auto text-[11px]">{{
          t('common.lines', { count: lines })
        }}</span>
        <button
          type="button"
          @click="emit('copy', detail.ddl)"
        >
          <AppIcon
            name="lucide:copy"
            :size="13"
          />{{ t('复制') }}
        </button>
        <button
          type="button"
          @click="emit('query', detail.ddl)"
        >
          <AppIcon
            name="lucide:square-terminal"
            :size="13"
          />{{ t('在编辑器中打开') }}
        </button>
      </div>
      <div
        class="scroll-thin flex overflow-x-auto py-3 pr-4 font-mono leading-[1.75]"
      >
        <div
          aria-hidden="true"
          class="text-txt-4 w-12 shrink-0 pr-4 text-right select-none"
        >
          <div
            v-for="n in lines"
            :key="n"
          >
            {{ n }}
          </div>
        </div>
        <DdlCode
          class="ddl-source"
          :source="detail.ddl"
          :kind="kind"
        />
      </div>
    </div>
    <p v-else>{{ t('无法生成 DDL') }}</p>
  </div>
</template>

<style scoped>
.metadata {
  color: var(--label-2);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.metadata-card {
  overflow: hidden;
  border-radius: 11px;
  background: var(--group-bg);
  box-shadow:
    inset 0 0 0 0.5px var(--sep-strong),
    0 1px 2px #0001;
}
th,
td {
  padding: 0 12px;
  height: 40px;
}
th {
  height: 36px;
  font-size: 11px;
  color: var(--label-3);
  font-weight: 600;
  white-space: nowrap;
}
th,
tbody tr:not(:last-child),
.meta-row:not(:last-child),
.ddl-toolbar {
  border-bottom: 1px solid var(--sep);
}
tbody tr:hover,
.ddl-toolbar button:hover {
  background: var(--fill-1);
}
code {
  padding: 2px 6px;
  border-radius: 5px;
  background: var(--fill-2);
  font-size: 10.5px;
}
.meta-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
}
[data-key='主键'] {
  --tone: var(--sys-yellow);
}
[data-key='唯一'] {
  --tone: var(--sys-purple);
}
[data-key='索引'] {
  --tone: var(--sys-blue);
}
.meta-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 9px;
  color: var(--tone, var(--sys-teal));
  background: color-mix(in srgb, currentColor 14%, transparent);
}
.meta-pill {
  border-radius: 999px;
  padding: 2px 6px;
  color: var(--tone, var(--label-2));
  background: color-mix(in srgb, currentColor 14%, transparent);
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
}
.empty > svg {
  padding: 16px;
  width: 56px;
  height: 56px;
  background: var(--fill-1);
  border-radius: 16px;
  color: var(--label-3);
  box-shadow: inset 0 0 0 0.5px var(--sep-strong);
}
.ddl-toolbar button {
  display: flex;
  align-items: center;
  gap: 6px;
  border-radius: 6px;
  padding: 4px 8px;
}
.ddl-source {
  padding: 0;
  white-space: pre;
  font-size: inherit;
  line-height: inherit;
  user-select: text;
}
</style>
