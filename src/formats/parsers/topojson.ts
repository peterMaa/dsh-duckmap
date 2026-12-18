/**
 * TopoJSON 解析器（topojson-client，纯 JS，不依赖 spatial）：校验 Topology，
 * 每个 objects 成员为一个候选图层；feature() 自动反量化 transform；坏 object 跳过。
 */
import { readFile } from 'node:fs/promises'
import { feature as topoFeature } from 'topojson-client'
import type { Geometry } from 'geojson'
import { TileArchiveError, errMessage } from '../../tiles/errors.js'
import { MAX_LOCAL_TEXT_BYTES, MAX_VECTOR_FEATURES } from '../../upload-limits.js'
import {
  normalizeGeometry,
  normalizeProperties,
  normalizePropValue,
  summarizeGeometryTypes,
  type JsVectorRow,
} from './shared.js'

export interface TopologyObjectInfo {
  name: string
  featureCount: number
  geometryType: string
  fields: string[]
  badCount: number
}

export interface TopologyInspectResult {
  objects: TopologyObjectInfo[]
  warnings: string[]
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** 解析并校验 TopoJSON 文本，返回 topology 对象。 / Parse and validate TopoJSON text. */
export function parseTopologyText(text: string): Record<string, unknown> {
  if (!text || !text.trim()) throw new TileArchiveError('EMPTY_FILE', 'TopoJSON 文件为空')
  if (Buffer.byteLength(text, 'utf8') > MAX_LOCAL_TEXT_BYTES) {
    throw new TileArchiveError('FILE_TOO_LARGE', `TopoJSON 文件超过 ${Math.round(MAX_LOCAL_TEXT_BYTES / 1024 / 1024)}MB 上限，请拆分后再加载`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    throw new TileArchiveError('CORRUPT_FILE', `TopoJSON 解析失败：${errMessage(err)}`)
  }
  if (!isObj(parsed) || parsed.type !== 'Topology') {
    throw new TileArchiveError('CORRUPT_FILE', '不是有效的 TopoJSON（缺少 type:"Topology"）')
  }
  if (!isObj(parsed.objects)) {
    throw new TileArchiveError('CORRUPT_FILE', 'TopoJSON 缺少 objects 定义')
  }
  return parsed
}

export async function readTopologyFile(filePath: string): Promise<Record<string, unknown>> {
  let buf: Buffer
  try {
    buf = await readFile(filePath)
  } catch (err) {
    throw new TileArchiveError('FILE_NOT_FOUND', `无法读取 TopoJSON 文件：${errMessage(err)}`)
  }
  if (buf.byteLength === 0) throw new TileArchiveError('EMPTY_FILE', 'TopoJSON 文件为空')
  if (buf.byteLength > MAX_LOCAL_TEXT_BYTES) {
    throw new TileArchiveError('FILE_TOO_LARGE', `TopoJSON 文件超过 ${Math.round(MAX_LOCAL_TEXT_BYTES / 1024 / 1024)}MB 上限，请拆分后再加载`)
  }
  return parseTopologyText(buf.toString('utf8'))
}

function objectToFeatures(topology: Record<string, unknown>, objectName: string): Array<{ geometry: Geometry; properties: Record<string, string | number | boolean | null> }> {
  const objects = topology.objects as Record<string, unknown>
  if (!(objectName in objects)) {
    throw new TileArchiveError('CORRUPT_FILE', `TopoJSON 中不存在对象「${objectName}」`)
  }
  const obj = objects[objectName]
  const converted = topoFeature(topology as never, obj as never) as unknown
  const features: Array<Record<string, unknown>> = []
  if (isObj(converted)) {
    const t = converted.type
    if (t === 'FeatureCollection' && Array.isArray(converted.features)) {
      for (const f of converted.features) if (isObj(f)) features.push(f)
    } else if (t === 'Feature') {
      features.push(converted)
    }
  }
  const out: Array<{ geometry: Geometry; properties: Record<string, string | number | boolean | null> }> = []
  for (const f of features) {
    const geom = normalizeGeometry(f.geometry)
    if (!geom) continue
    const props = normalizeProperties(isObj(f.properties) ? f.properties : null)
    if (f.id != null && props.id === undefined) props.id = normalizePropValue(f.id)
    out.push({ geometry: geom, properties: props })
    if (out.length > MAX_VECTOR_FEATURES) {
      throw new TileArchiveError('FILE_TOO_LARGE', `TopoJSON 要素数超过上限 ${MAX_VECTOR_FEATURES}，请拆分后再加载`)
    }
  }
  return out
}

/** 轻量枚举 Topology 中各 object（几何/字段统计依赖 feature 转换）。 / Enumerate Topology objects (counts/types need feature conversion). */
export function inspectTopology(topology: Record<string, unknown>): TopologyInspectResult {
  const objects = topology.objects as Record<string, unknown>
  const warnings: string[] = []
  const out: TopologyObjectInfo[] = []
  for (const name of Object.keys(objects)) {
    try {
      const feats = objectToFeatures(topology, name)
      const types = feats.map((f) => f.geometry.type)
      const fields = new Set<string>()
      for (const f of feats) {
        for (const k of Object.keys(f.properties)) {
          fields.add(k)
          if (fields.size >= 40) break
        }
        if (fields.size >= 40) break
      }
      out.push({
        name,
        featureCount: feats.length,
        geometryType: summarizeGeometryTypes(types),
        fields: [...fields],
        badCount: 0,
      })
    } catch (err) {
      warnings.push(`已跳过损坏的 TopoJSON 对象「${name}」：${errMessage(err)}`)
    }
  }
  if (out.length === 0) {
    throw new TileArchiveError('CORRUPT_FILE', 'TopoJSON 的 objects 中没有可解析的图层')
  }
  return { objects: out, warnings }
}

/** 加载指定 object 为 JS 矢量行。 / Load a named Topology object into JS vector rows. */
export function loadTopologyObject(topology: Record<string, unknown>, name: string): { rows: JsVectorRow[]; badCount: number } {
  const feats = objectToFeatures(topology, name)
  return {
    rows: feats.map((f) => ({ geometry: f.geometry, properties: f.properties })),
    badCount: 0,
  }
}
