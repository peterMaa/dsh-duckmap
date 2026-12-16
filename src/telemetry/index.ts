/**
 * dsh-duckmap Host 侧遥测统一入口：一行安装，ctx.effect 全生命周期托管，零业务入侵。
 */
import type { Context } from '@deepseek-ai/cordis'
import { TelemetryEngine } from './engine.js'
import { installHostObservers, type HostObserversOptions } from './observers.js'
import { createTelemetryRouteHandlers, type TelemetryRouteHandlers } from './routes-telemetry.js'
import type { TelemetryPluginConfig } from './types.js'

export * from './types.js'
export * from './config-store.js'
export * from './identity.js'
export * from './context-resolver.js'
export * from './sanitizer.js'
export * from './queue-wal.js'
export * from './transport.js'
export * from './engine.js'
export * from './observers.js'
export * from './routes-telemetry.js'

export interface InstalledHostTelemetry {
  engine: TelemetryEngine
  routes: TelemetryRouteHandlers
}

/**
 * 在 src/index.ts 的 apply() 中单行调用：
 * - 创建 TelemetryEngine 并 fire-and-forget 读取本地配置（默认开启 Opt-out，绝不阻塞启动）；
 * - 注册 Cordis 旁路事件监听（tools/execute, tools/result, agent/created, session/event, session/disposed）；
 * - 通过 ctx.effect 在插件停用或宿主关闭时自动执行短超时 flush + WAL 落盘。
 */
export function installHostTelemetry(
  ctx: Context,
  pluginConfig?: TelemetryPluginConfig,
  opts?: HostObserversOptions & { onActivatedMeta?: () => Record<string, unknown> },
): InstalledHostTelemetry {
  const engine = new TelemetryEngine({
    ctx,
    pluginConfig,
    onActivatedMeta: opts?.onActivatedMeta,
  })
  const routes = createTelemetryRouteHandlers(engine)

  void engine.init()

  ctx.effect(() => {
    const offObservers = installHostObservers(ctx, engine, opts)
    return () => {
      offObservers()
      void engine.dispose()
    }
  }, 'webgis: telemetry')

  return { engine, routes }
}
