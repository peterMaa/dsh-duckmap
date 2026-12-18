declare module 'topojson-client' {
  import type { Geometry, GeoJsonProperties } from 'geojson'

  export interface TopoFeature {
    type: 'Feature'
    id?: string | number
    geometry: Geometry | null
    properties: GeoJsonProperties
  }

  export interface TopoFeatureCollection {
    type: 'FeatureCollection'
    features: TopoFeature[]
  }

  export function feature(topology: unknown, object: unknown): TopoFeature | TopoFeatureCollection
  export function object(topology: unknown, object: unknown): unknown
  export function mesh(topology: unknown, object?: unknown, filter?: (a: unknown, b: unknown) => boolean): unknown
  export function merge(topology: unknown, objects: unknown): unknown
  export function neighbors(objects: unknown[]): number[][]
  export function bbox(topology: unknown): [number, number, number, number]
}
