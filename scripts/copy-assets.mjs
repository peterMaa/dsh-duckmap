// 构建后把 maplibre 的 CSS 与 worker 脚本复制到 assets/，由 host 白名单路由提供。
// 避免在 client bundle 里打包 CSS/worker 的复杂问题。
// Post-build step: copy MapLibre CSS and worker scripts into `assets/` to be served by the host allowlist route,
// avoiding complex CSS/worker bundling inside the client closure bundle.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))

// 从 node_modules/maplibre-gl/dist 解析（maplibre-gl 是 devDependency，构建期可用）
// Resolve from `node_modules/maplibre-gl/dist` (`maplibre-gl` is a devDependency available at build time)
const distDir = resolve(dirname(require.resolve('maplibre-gl/package.json')), 'dist')

const targets = [
  ['maplibre-gl.css', join(root, 'assets', 'maplibre-gl.css')],
  ['maplibre-gl-csp-worker.js', join(root, 'assets', 'maplibre-gl-csp-worker.js')],
]

for (const [name, out] of targets) {
  mkdirSync(dirname(out), { recursive: true })
  copyFileSync(join(distDir, name), out)
  console.log(`copied ${name} -> ${out}`)
}

// GeoArrow earcut worker（面图层百万级并行三角剖分）。geoarrow-js 的 dist 子路径被 exports 挡住，
// 走入口解析定位包根 dist 目录。缺失不阻断构建（面 earcut 回落主线程）。
// GeoArrow earcut worker (parallel polygon triangulation for million-scale polygon layers). Because `geoarrow-js`
// package `exports` block direct `/dist` subpaths, locate its `dist` directory via the main entry; non-fatal if missing
// (polygon earcut falls back to the main thread).
try {
  const gjsEntry = require.resolve('@geoarrow/geoarrow-js')
  const worker = join(dirname(gjsEntry), 'earcut-worker.min.js')
  const out = join(root, 'assets', 'earcut-worker.min.js')
  mkdirSync(dirname(out), { recursive: true })
  copyFileSync(worker, out)
  console.log('copied earcut-worker.min.js')
} catch (err) {
  console.warn('earcut worker 未找到（@geoarrow/geoarrow-js 缺失），面图层 earcut 走主线程兜底 / earcut worker not found (@geoarrow/geoarrow-js missing); falling back to main-thread triangulation')
}

// Draco WASM 解码器（自托管给 Tile3DLayer，避免运行时访问外网 unpkg/gstatic CDN）
// Draco WASM decoder (self-hosted for Tile3DLayer to avoid external unpkg/gstatic CDN fetches at runtime)
try {
  let dracoDir = ''
  try {
    dracoDir = resolve(dirname(require.resolve('@loaders.gl/draco')), 'libs')
  } catch {
    dracoDir = join(root, 'node_modules', '@loaders.gl', 'draco', 'dist', 'libs')
  }
  if (!existsSync(join(dracoDir, 'draco_decoder.wasm'))) {
    dracoDir = join(root, 'node_modules', '@loaders.gl', 'draco', 'dist', 'libs')
  }
  for (const name of ['draco_decoder.wasm', 'draco_wasm_wrapper.js']) {
    const src = join(dracoDir, name)
    const out = join(root, 'assets', name)
    mkdirSync(dirname(out), { recursive: true })
    copyFileSync(src, out)
    console.log(`copied ${name} -> ${out}`)
  }
} catch (err) {
  console.warn('Draco 解码器未找到（@loaders.gl/draco 缺失），压缩 3D Tiles 解码将受限 / Draco decoder not found (@loaders.gl/draco missing); compressed 3D Tiles decoding will be limited')
}
