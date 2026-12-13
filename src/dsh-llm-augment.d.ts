/**
 * 给 `@deepseek-ai/dsh-llm` 增补**本插件自己的**消息来源 kind。
 *
 * ## 为什么需要
 *
 * 0.1.5 的 `MessageSourceMap` 有一个通用兜底项：
 * ```ts
 * plugin: { kind: 'plugin'; plugin: string } & ContextFormed
 * ```
 * **0.1.7 删掉了它**，并在 `dsh-llm` 注释里写明替代方式：
 *
 * > Merge-extensible sum type — each producer declares its own `kind` in its own module;
 * > there is no shared catch-all `plugin` kind.
 *
 * 0.1.7 内置只剩 `user | model | tool | system-prompt`，其余 kind 全部由各生产包自行增补
 * （`dsh-tools` 的 `'tool-registry'`/`'ptc-mode'`、`dsh-agent` 的 `'model-selection'`、
 * `dsh-user-approval` 等）。本文件就是照 `dsh-tools/lib/types/index.d.ts` 的写法。
 *
 * ## 为什么不退回 `kind: 'user'`
 *
 * `user` 的语义是「这条消息由用户产生」。视觉委托链是**插件自己发起**的调用，用 `user`
 * 会谎报来源 —— `MessageSource` 供持久化与转录渲染消费，谎报会污染这两处。
 * 按官方扩展点自声明 kind 才是对的，且与宿主内置生产者同权限。
 *
 * ## 两个必须照做的细节（否则增补静默不生效）
 *
 * 1. 增补目标写**包根** `'@deepseek-ai/dsh-llm'`，不写 `/message` 子路径 —— 后者指向
 *    声明 `MessageSourceMap` 的文件，但 TS 的合并走的是 import 说明符解析到的模块入口，
 *    指向子路径时合并不进去（实测：改回子路径后 tsc 立刻报 `"webgis"` 不可赋值）。
 * 2. 本文件必须 `import` 该包，使它进入 program；否则 `declare module` 会被当成**环境模块
 *    声明**而非增补，同样不合并。下面那行 type-only 空导入就是干这个的。
 *
 * Augment `@deepseek-ai/dsh-llm` with **this plugin's own** message-source kind.
 *
 * ## Why this is needed
 *
 * Version 0.1.5's `MessageSourceMap` had a generic catch-all entry:
 * ```ts
 * plugin: { kind: 'plugin'; plugin: string } & ContextFormed
 * ```
 * **0.1.7 removed it** and documented the replacement in the `dsh-llm` comments:
 *
 * > Merge-extensible sum type — each producer declares its own `kind` in its own module;
 * > there is no shared catch-all `plugin` kind.
 *
 * In 0.1.7 only `user | model | tool | system-prompt` remain built in; every other kind is declared by its producing package (`'tool-registry'`/`'ptc-mode'` from `dsh-tools`, `'model-selection'` from `dsh-agent`, `dsh-user-approval`, etc.). This file follows the pattern in `dsh-tools/lib/types/index.d.ts`.
 *
 * ## Why not fall back to `kind: 'user'`
 *
 * `user` means "this message was produced by the user". The vision-delegation chain is a call **initiated by the plugin itself**; using `user` would misreport the source — `MessageSource` is consumed by persistence and transcript rendering, and misreporting would corrupt both. Declaring a kind at the official extension point is correct and grants the same privileges as host built-in producers.
 *
 * ## Two details that must be followed exactly (otherwise the augmentation silently fails)
 *
 * 1. Target the **package root** `'@deepseek-ai/dsh-llm'`, not the `/message` subpath — the latter points at the file declaring `MessageSourceMap`, but TypeScript merges through the module entry resolved from the import specifier, so the subpath does not merge (verified: after switching back to the subpath, tsc immediately reports `"webgis"` is not assignable).
 * 2. This file must `import` the package so it enters the program; otherwise `declare module` is treated as an **ambient module declaration** rather than an augmentation, and again does not merge. The type-only empty import below exists for that purpose.
 */
import type {} from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** WebGIS 插件自身发起的 LLM 调用（视觉委托链，见 `vision-chain.ts`）。 / LLM calls initiated by the WebGIS plugin itself (vision delegation chain, see `vision-chain.ts`). */
    webgis: { kind: 'webgis' }
  }
}
