import { reactive } from 'vue'

type DockerStatus = 'all' | 'running' | 'issues' | 'stopped'

/** 页面负责获取容器，侧栏只共享当前主机的筛选条件与统计。 */
function initialFilters() {
  return {
    activeHostId: '',
    statusFilter: 'all' as DockerStatus,
    project: null as string | null,
    counts: { all: 0, running: 0, issues: 0, stopped: 0 },
    projects: [] as { key: string; count: number }[],
  }
}

const filters = reactive(initialFilters())

/** 主机列表和容器列表共享同一份筛选条件。 */
export function useDockerFilters() {
  return filters
}

/** 离开或更改主机时不展示上一个端点的状态。 */
export function resetDockerFilters(): void {
  Object.assign(filters, initialFilters())
}
