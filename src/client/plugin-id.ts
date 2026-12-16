/**
 * 插件在 DSH 客户端模块表中的根 id，必须等于 npm 包名。
 * Root id of the plugin in the DSH client module table; must equal the npm package name.
 *
 * 发布到 npmjs 的包名为 `dsh-duckmap`，因此浏览器模块 id 为
 * `dsh-duckmap`（shell）与 `dsh-duckmap/<chunk>`（懒 chunk）。
 * Published to npmjs as `dsh-duckmap`, so browser module ids are
 * `dsh-duckmap` (shell) and `dsh-duckmap/<chunk>` (lazy chunks).
 *
 * 该常量同时被 tsdown.config.ts（构建产物 id）与 chunk-loader.ts（运行时解析 id）引用，
 * 改名时只改这一处。
 * Shared by tsdown.config.ts (build-time artifact id) and chunk-loader.ts (runtime lookup id);
 * keep this as the single place to change when the package is renamed.
 */
export const PLUGIN_ID = 'dsh-duckmap'
