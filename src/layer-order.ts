/**
 * 图层叠放顺序（纯函数，零依赖，可单测）。
 * Layer z-order utilities (pure functions, zero dependencies, unit-testable).
 *
 * 约定：`state.layers` 数组**从下到上**（数组末尾 = 地图最上层）。
 * Convention: `state.layers` is ordered **bottom-to-top** (array end = topmost layer on map).
 * - 新建图层 append 到末尾 → 新图层默认在最上面（与历史行为一致）。 / Newly created layers append to the end → rendered on top by default.
 * - 图层面板显示时反转（顶部 = 地图最上层），拖动"上移"= 数组下标增大。 / Layer panel reverses display (top = topmost on map); moving "up" increases the array index.
 *
 * 不在这里碰渲染：客户端按数组顺序用 map.moveLayer 施加 z-order。
 * Does not touch rendering here: the client applies z-order via map.moveLayer in array order.
 */

/** 把 id 对应的元素移动到 toIndex（越界钳制）。找不到 id 时原样返回（不报错，调用方先行校验）。 / Move element matching `id` to `toIndex` (clamped); returns original array if `id` is not found. */
export function moveLayerTo<T extends { id: string }>(layers: T[], id: string, toIndex: number): T[] {
  const from = layers.findIndex((l) => l.id === id)
  if (from < 0) return layers
  if (!Number.isFinite(toIndex)) return layers
  const rest = layers.filter((_, i) => i !== from)
  const to = Math.max(0, Math.min(rest.length, Math.round(toIndex)))
  return [...rest.slice(0, to), layers[from]!, ...rest.slice(to)]
}

/** 按方向移动：up=上移一层（更顶）/ down=下移一层 / top=置顶 / bottom=置底。 / Move layer by direction: up = one step higher / down = one step lower / top = topmost / bottom = bottommost. */
export function moveLayerBy<T extends { id: string }>(
  layers: T[],
  id: string,
  direction: 'up' | 'down' | 'top' | 'bottom',
): T[] {
  const from = layers.findIndex((l) => l.id === id)
  if (from < 0) return layers
  const last = layers.length - 1
  const to = direction === 'top' ? last
    : direction === 'bottom' ? 0
      : direction === 'up' ? Math.min(last, from + 1)
        : Math.max(0, from - 1)
  return moveLayerTo(layers, id, to)
}
