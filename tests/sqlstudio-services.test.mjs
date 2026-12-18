import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DuckDbEngine } from '../lib/duckdb/engine.js'
import { createSqlStudioManager } from '../lib/sql-studio/manager.js'
import { assertPublicHost, fetchData } from '../lib/http-fetch.js'
import { wfsFetchFeatures, parseWfsCapabilities, parseDescribeFeatureType, buildWfsGetFeatureUrl } from '../lib/sql-studio/adapters/wfs.js'
import { resolveSameOriginNext, ogcCollectionsUrlOf, parseOgcCollections, ogcFetchFeatures } from '../lib/sql-studio/adapters/ogc-features.js'
import { parseArcgisUrl, arcgisLayerUrl, parseArcgisProbe, parseArcgisLayerMeta, esriGeometryToGeoJson } from '../lib/sql-studio/adapters/arcgis.js'
import { parseWmsCapabilities, probeWms, buildWmsGetFeatureInfoUrl, parseWmsFeatureInfoResponse } from '../lib/sql-studio/adapters/wms.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const httpErr = (status, msg = 'http error') => Object.assign(new Error(msg), { code: 'HTTP_ERROR', status })

let tmpRoot
let engine

before(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'studio-services-test-'))
  engine = new DuckDbEngine({ maxTotalRows: 1000 })
})

after(async () => {
  await engine.close()
  rmSync(tmpRoot, { recursive: true, force: true })
})

function makeManager(extra = {}) {
  return createSqlStudioManager({
    engine,
    stateFor: () => ({ layers: [] }),
    sessionWorkDir: async () => undefined,
    tmpRoot,
    ...extra,
  })
}

/** 构造可记录调用的注入 fetch。 / Build a recording injected fetch. */
function makeFetch(handler) {
  const calls = []
  const fetchFn = async (url, opts = {}) => {
    const u = new URL(url)
    const call = { url, u, opts, n: calls.length + 1 }
    calls.push(call)
    const r = await handler(call, calls)
    if (r && r.throw) throw r.throw
    const body = r?.body !== undefined ? r.body : r?.json !== undefined ? JSON.stringify(r.json) : ''
    return {
      buffer: Buffer.isBuffer(body) ? body : Buffer.from(String(body)),
      contentType: r?.contentType ?? 'application/json',
      finalUrl: url,
      status: r?.status ?? 200,
    }
  }
  return { fetch: fetchFn, calls }
}

// ---------------------------------------------------------------------------
// WFS fixtures
// ---------------------------------------------------------------------------

const WFS_URL = 'http://wfs.example.com/wfs'
const wfsCapsXml = `<?xml version="1.0" encoding="UTF-8"?>
<wfs:WFS_Capabilities version="2.0.0" xmlns:wfs="http://www.opengis.net/wfs/2.0">
  <wfs:FeatureTypeList>
    <wfs:FeatureType>
      <wfs:Name>topp:places</wfs:Name>
      <wfs:Title>Places</wfs:Title>
      <wfs:DefaultCRS>urn:ogc:def:crs:EPSG::4326</wfs:DefaultCRS>
      <wfs:OutputFormats>
        <wfs:Format>application/json; subtype=geojson</wfs:Format>
        <wfs:Format>application/gml+xml; version=3.2</wfs:Format>
      </wfs:OutputFormats>
    </wfs:FeatureType>
    <wfs:FeatureType>
      <wfs:Name>topp:roads</wfs:Name>
      <wfs:Title>Roads</wfs:Title>
      <wfs:DefaultCRS>urn:ogc:def:crs:OGC:1.3:CRS84</wfs:DefaultCRS>
    </wfs:FeatureType>
  </wfs:FeatureTypeList>
</wfs:WFS_Capabilities>`

const wfsXsd = `<?xml version="1.0" encoding="UTF-8"?>
<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:gml="http://www.opengis.net/gml/3.2" xmlns:topp="http://www.openplans.org/topp" targetNamespace="http://www.openplans.org/topp">
  <xsd:complexType name="placesType">
    <xsd:complexContent>
      <xsd:extension base="gml:AbstractFeatureType">
        <xsd:sequence>
          <xsd:element name="name" type="xsd:string" minOccurs="0"/>
          <xsd:element name="population" type="xsd:int" minOccurs="0"/>
          <xsd:element name="geom" type="gml:PointPropertyType" minOccurs="0"/>
        </xsd:sequence>
      </xsd:extension>
    </xsd:complexContent>
  </xsd:complexType>
</xsd:schema>`

const wfsGeojson = {
  type: 'FeatureCollection',
  numberMatched: 2,
  numberReturned: 2,
  features: [
    { type: 'Feature', properties: { name: 'Alpha', population: 100 }, geometry: { type: 'Point', coordinates: [116.4, 39.9] } },
    { type: 'Feature', properties: { name: 'Beta', population: 200 }, geometry: { type: 'Point', coordinates: [116.5, 39.95] } },
  ],
}

const wfsGml3 = `<?xml version="1.0" encoding="UTF-8"?>
<wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs/2.0" xmlns:gml="http://www.opengis.net/gml/3.2" xmlns:topp="http://www.openplans.org/topp" numberMatched="1" numberReturned="1">
  <wfs:member>
    <topp:places gml:id="places.1">
      <topp:name>Gamma</topp:name>
      <topp:population>300</topp:population>
      <topp:geom>
        <gml:Point srsName="urn:ogc:def:crs:EPSG::4326" gml:id="p1"><gml:pos>39.9 116.4</gml:pos></gml:Point>
      </topp:geom>
    </topp:places>
  </wfs:member>
</wfs:FeatureCollection>`

const wfsGml2 = `<?xml version="1.0" encoding="UTF-8"?>
<wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs" xmlns:gml="http://www.opengis.net/gml" xmlns:topp="http://www.openplans.org/topp">
  <gml:featureMember>
    <topp:places>
      <topp:name>Delta</topp:name>
      <topp:geom><gml:Point srsName="EPSG:4326"><gml:coordinates>39.8,116.3</gml:coordinates></gml:Point></topp:geom>
    </topp:places>
  </gml:featureMember>
</wfs:FeatureCollection>`

const wfsException = (msg) =>
  `<?xml version="1.0"?><ows:ExceptionReport xmlns:ows="http://www.opengis.net/ows/1.1"><ows:Exception exceptionCode="InvalidParameterValue"><ows:ExceptionText>${msg}</ows:ExceptionText></ows:Exception></ows:ExceptionReport>`

function makeWfsFetch(handlers = {}) {
  return makeFetch((call) => {
    const p = call.u.searchParams
    const req = (p.get('request') ?? '').toLowerCase()
    if (req === 'getcapabilities') return { body: wfsCapsXml, contentType: 'text/xml' }
    if (req === 'describefeaturetype') return { body: wfsXsd, contentType: 'application/xml' }
    if (req === 'getfeature') {
      if (handlers.getfeature) return handlers.getfeature(call)
      const fmt = p.get('outputFormat') ?? ''
      if (/json/i.test(fmt)) return { json: wfsGeojson }
      return { body: wfsGml3, contentType: 'application/gml+xml' }
    }
    return { throw: httpErr(404, 'unexpected ' + call.url) }
  })
}

test('WFS：探测、DescribeFeatureType 字段、GeoJSON 视口加载缓存与查询、移除服务', async () => {
  const { fetch, calls } = makeWfsFetch()
  const mgr = makeManager({ fetch })
  try {
    const probe = await mgr.servicesProbe({ url: WFS_URL })
    assert.equal(probe.kind, 'wfs')
    assert.equal(probe.version, '2.0.0')
    assert.equal(probe.layers.length, 2)
    const places = probe.layers.find((l) => l.id === 'topp:places')
    assert.equal(places.title, 'Places')
    assert.equal(places.crs, 'EPSG:4326')
    assert.deepEqual(places.formats, ['application/json; subtype=geojson', 'application/gml+xml; version=3.2'])
    assert.equal(probe.layers.find((l) => l.id === 'topp:roads').crs, 'CRS84')
    assert.equal(calls.length, 1, 'WFS 自动探测成功时不应再尝试其他协议')

    const sid = 'wfs-1'
    const added = await mgr.servicesAdd(sid, { url: WFS_URL, kind: 'wfs', layerId: 'topp:places' })
    const item = added.service
    assert.equal(item.kind, 'wfs')
    assert.equal(item.sqlName, 'places')
    assert.equal(item.status, 'not_loaded')
    assert.equal(item.rowCap, 10000)
    assert.equal(item.spatial, true)
    assert.equal(item.geometryField, 'geom')
    assert.equal(item.fields.find((f) => f.name === 'name').type, 'VARCHAR')
    assert.equal(item.fields.find((f) => f.name === 'population').type, 'BIGINT')
    assert.ok(item.tags.includes('WFS'))
    const dft = calls.find((c) => (c.u.searchParams.get('request') ?? '').toLowerCase() === 'describefeaturetype')
    assert.equal(dft.u.searchParams.get('typeNames'), 'topp:places')
    assert.equal(dft.u.searchParams.get('version'), '2.0.0')
    assert.equal(dft.u.searchParams.get('service'), 'WFS')

    // 非 WMS 服务拒绝 WMS 点查
    await assert.rejects(
      () => mgr.wmsQuery(sid, {
        serviceId: item.id,
        mapViewport3857: [12900000, 4800000, 13000000, 4900000],
        width: 800,
        height: 600,
        pixel: { x: 400, y: 300 },
      }),
      (e) => e.code === 'SERVICE_NOT_QUERYABLE',
    )

    const loaded = await mgr.servicesLoad(sid, { serviceId: item.id, bbox: [116, 39, 117, 40], zoom: 10 })
    assert.equal(loaded.service.status, 'loaded')
    assert.equal(loaded.service.cache.rowCount, 2)
    assert.deepEqual(loaded.service.cache.loadedBbox, [116, 39, 117, 40])
    assert.equal(loaded.service.cache.truncated, false)
    assert.equal(loaded.service.cache.stale, false)
    const gfCall = calls.find((c) => (c.u.searchParams.get('request') ?? '').toLowerCase() === 'getfeature')
    const gp = gfCall.u.searchParams
    assert.equal(gp.get('typeNames'), 'topp:places')
    assert.equal(gp.get('srsName'), 'urn:ogc:def:crs:OGC:1.3:CRS84')
    assert.equal(gp.get('bbox'), '116,39,117,40')
    assert.equal(gp.get('outputFormat'), 'application/json; subtype=geojson')
    assert.equal(gp.get('count'), '1000')
    assert.equal(gp.get('service'), 'WFS')
    assert.equal(gp.get('version'), '2.0.0')

    const cnt = await mgr.query(sid, { sql: `SELECT COUNT(*) AS c FROM ${item.sqlName}` })
    assert.equal(Number(cnt.rows[0][0]), 2)
    const rows = await mgr.query(sid, { sql: `SELECT name, population FROM ${item.sqlName} ORDER BY name` })
    assert.deepEqual(rows.rows.map((r) => [r[0], Number(r[1])]), [['Alpha', 100], ['Beta', 200]])
    const geomRes = await mgr.query(sid, { sql: `SELECT * FROM ${item.sqlName} WHERE name = 'Alpha'` })
    const geomIdx = geomRes.columns.findIndex((c) => c.isGeometry)
    assert.ok(geomIdx >= 0, '服务缓存表应包含 GEOMETRY 列')
    const gj = JSON.parse(geomRes.rows[0][geomIdx])
    assert.equal(gj.type, 'Point')
    assert.deepEqual(gj.coordinates.slice(0, 2), [116.4, 39.9])

    await mgr.servicesRemove(sid, item.id)
    const cat = await mgr.catalog(sid)
    assert.equal(cat.services.length, 0)
    await assert.rejects(
      () => mgr.query(sid, { sql: `SELECT COUNT(*) FROM ${item.sqlName}` }),
      (e) => ['TABLE_NOT_ALLOWED', 'SQL_PARSE_ERROR', 'SQL_REJECTED'].includes(e.code),
    )
    await assert.rejects(() => mgr.servicesRemove(sid, item.id), (e) => e.code === 'SERVICE_NOT_FOUND')
  } finally {
    await mgr.disposeAll()
  }
})

test('WFS 适配器：CRS 轴向回退（CRS84→EPSG:4326 交换 bbox）、GeoJSON→GML 3.2/2.1 回退、URL 构造与 XSD 解析', async () => {
  assert.equal(parseWfsCapabilities('<Foo/>'), null)
  assert.throws(
    () => parseWfsCapabilities('<ows:ExceptionReport xmlns:ows="http://www.opengis.net/ows/1.1"><ows:Exception><ows:ExceptionText>Bad layer</ows:ExceptionText></ows:Exception></ows:ExceptionReport>'),
    (e) => e.code === 'PROBE_FAILED' && /Bad layer/.test(e.message),
  )
  const parsedXsd = parseDescribeFeatureType(wfsXsd)
  assert.equal(parsedXsd.geometryField, 'geom')
  assert.deepEqual(parsedXsd.fields.map((f) => [f.name, f.type]), [['name', 'VARCHAR'], ['population', 'BIGINT']])
  assert.throws(() => parseDescribeFeatureType('<notSchema/>'), (e) => e.code === 'SERVICE_PARSE_ERROR')

  const urlDefault = new URL(buildWfsGetFeatureUrl({ url: WFS_URL, version: '2.0.0', layerId: 'topp:places', rowCap: 50, bbox: [116, 39, 117, 40], deadline: 1 }))
  assert.equal(urlDefault.searchParams.get('srsName'), 'urn:ogc:def:crs:OGC:1.3:CRS84')
  assert.equal(urlDefault.searchParams.get('bbox'), '116,39,117,40')
  assert.equal(urlDefault.searchParams.get('count'), '50')
  const urlFallback = new URL(buildWfsGetFeatureUrl({ url: WFS_URL, version: '2.0.0', layerId: 'topp:places', rowCap: 50, bbox: [116, 39, 117, 40], deadline: 1 }, true))
  assert.equal(urlFallback.searchParams.get('srsName'), 'EPSG:4326')
  assert.equal(urlFallback.searchParams.get('bbox'), '39,116,40,117')

  const now = () => 1_700_000_000_000
  const deadline = 1_700_000_030_000

  // 轴向回退：CRS84 返回异常 → EPSG:4326 交换 bbox 后成功
  const axisFetch = makeFetch((call) => {
    const p = call.u.searchParams
    if ((p.get('request') ?? '').toLowerCase() !== 'getfeature') return { throw: httpErr(404) }
    if ((p.get('srsName') ?? '').includes('CRS84')) {
      return { body: wfsException('Invalid CRS axis order in bbox parameter'), contentType: 'text/xml' }
    }
    return {
      json: {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: { name: 'Swapped' }, geometry: { type: 'Point', coordinates: [116.4, 39.9] } }],
      },
    }
  })
  const axisRes = await wfsFetchFeatures({ fetch: axisFetch.fetch, now }, {
    url: WFS_URL, version: '2.0.0', layerId: 'topp:places', rowCap: 50, bbox: [116, 39, 117, 40], deadline,
  })
  assert.equal(axisRes.axisFallback, true)
  assert.equal(axisRes.features.length, 1)
  assert.equal(axisRes.features[0].properties.name, 'Swapped')
  assert.equal(axisFetch.calls.length, 2)
  assert.equal(axisFetch.calls[0].u.searchParams.get('srsName'), 'urn:ogc:def:crs:OGC:1.3:CRS84')
  assert.equal(axisFetch.calls[0].u.searchParams.get('bbox'), '116,39,117,40')
  assert.equal(axisFetch.calls[1].u.searchParams.get('srsName'), 'EPSG:4326')
  assert.equal(axisFetch.calls[1].u.searchParams.get('bbox'), '39,116,40,117')

  // GeoJSON 输出格式报错 → GML 3.2 回退（GML 内 EPSG:4326 轴向交换）
  const gmlFetch = makeFetch((call) => {
    const p = call.u.searchParams
    const fmt = p.get('outputFormat') ?? ''
    if (/json/i.test(fmt)) {
      return { body: wfsException('outputFormat application/json is not supported'), contentType: 'text/xml' }
    }
    return { body: wfsGml3, contentType: 'application/gml+xml' }
  })
  const gmlRes = await wfsFetchFeatures({ fetch: gmlFetch.fetch, now }, {
    url: WFS_URL, version: '2.0.0', layerId: 'topp:places', rowCap: 50, bbox: [116, 39, 117, 40], deadline,
  })
  assert.equal(gmlRes.useGml, true)
  assert.ok(/gml\/3\.2|version=3\.2/.test(gmlRes.outputFormat), gmlRes.outputFormat)
  assert.equal(gmlRes.axisFallback, false)
  assert.equal(gmlRes.features.length, 1)
  const gProps = gmlRes.features[0].properties
  assert.equal(gProps.name, 'Gamma')
  assert.equal(Number(gProps.population), 300)
  assert.deepEqual(gmlRes.features[0].geometry.coordinates, [116.4, 39.9])
  assert.ok(gmlFetch.calls.length >= 2)

  // WFS 1.1.0 → GML 2.1 回退（typeName / maxFeatures / gml:coordinates）
  const v1Fetch = makeFetch((call) => {
    const fmt = call.u.searchParams.get('outputFormat') ?? ''
    if (/json/i.test(fmt)) return { body: wfsException('outputFormat json is not supported'), contentType: 'text/xml' }
    return { body: wfsGml2, contentType: 'text/xml' }
  })
  const v1Res = await wfsFetchFeatures({ fetch: v1Fetch.fetch, now }, {
    url: WFS_URL, version: '1.1.0', layerId: 'topp:places', rowCap: 10, bbox: [116, 39, 117, 40], deadline,
  })
  assert.equal(v1Res.useGml, true)
  assert.ok(/gml\/2\.1/i.test(v1Res.outputFormat), v1Res.outputFormat)
  assert.equal(v1Res.features.length, 1)
  assert.equal(v1Res.features[0].properties.name, 'Delta')
  assert.deepEqual(v1Res.features[0].geometry.coordinates, [116.3, 39.8])
  const firstV1 = v1Fetch.calls[0].u.searchParams
  assert.equal(firstV1.get('version'), '1.1.0')
  assert.equal(firstV1.get('typeName'), 'topp:places')
  assert.equal(firstV1.get('maxFeatures'), '10')
  assert.equal(firstV1.get('typeNames'), null)
})

// ---------------------------------------------------------------------------
// OGC API Features fixtures
// ---------------------------------------------------------------------------

const OGC_URL = 'http://ogc.example.com/ogc'
const OGC_COLLECTIONS_URL = 'http://ogc.example.com/ogc/collections'

function makeOgcServer(ids, hooks = {}) {
  const state = { fetchCount: 0 }
  const rec = makeFetch(async (call) => {
    const u = call.u
    const p = u.searchParams
    if (u.pathname === '/ogc' && p.get('f') === 'json') return { json: { title: 'Landing', links: [] } }
    const m = /^\/ogc\/collections(?:\/([^/]+))?(?:\/(items|queryables))?$/.exec(u.pathname)
    if (!m) return { throw: httpErr(404, 'unexpected ' + call.url) }
    const [, id, sub] = m
    if (!id) {
      return {
        json: {
          collections: ids.map((c) => (c === 'blocked'
            ? { id: c, title: 'Blocked', crs: ['http://www.opengis.net/def/crs/EPSG/0/3857'] }
            : {
                id: c,
                title: `Layer ${c}`,
                crs: ['http://www.opengis.net/def/crs/OGC/1.3/CRS84'],
                extent: { spatial: { bbox: [[116, 39, 117, 40]] } },
              })),
        },
      }
    }
    if (sub === 'queryables') {
      return {
        json: {
          properties: {
            name: { type: 'string' },
            lanes: { type: 'integer' },
            length: { type: 'number' },
            built: { type: 'string', format: 'date-time' },
          },
        },
      }
    }
    if (sub === 'items') {
      state.fetchCount += 1
      if (hooks.onItems) return await hooks.onItems(call, id, state)
      return {
        json: {
          type: 'FeatureCollection',
          features: [{ type: 'Feature', properties: { name: `${id}-1`, lanes: 2 }, geometry: { type: 'Point', coordinates: [116.4, 39.9] } }],
        },
      }
    }
    return { throw: httpErr(404, 'unexpected ' + call.url) }
  })
  return { ...rec, state }
}

test('OGC API Features：collections/queryables 探测、CRS 校验、视口 items 加载与查询', async () => {
  const server = makeOgcServer(['roads', 'blocked'])
  const mgr = makeManager({ fetch: server.fetch })
  try {
    const sid = 'ogc-1'
    const probe = await mgr.servicesProbe({ url: OGC_URL })
    assert.equal(probe.kind, 'ogc-api-features')
    assert.equal(probe.collectionsUrl, OGC_COLLECTIONS_URL)
    assert.equal(probe.layers.length, 2)
    const roads = probe.layers.find((l) => l.id === 'roads')
    assert.equal(roads.title, 'Layer roads')
    assert.equal(roads.crs, 'CRS84')
    assert.deepEqual(roads.bbox, [116, 39, 117, 40])
    const blocked = probe.layers.find((l) => l.id === 'blocked')
    assert.equal(blocked.crs, 'http://www.opengis.net/def/crs/EPSG/0/3857')

    const added = await mgr.servicesAdd(sid, { url: OGC_URL, kind: 'ogc-api-features', layerId: 'roads', rowCap: 999999 })
    const item = added.service
    assert.equal(item.kind, 'ogc-api-features')
    assert.ok(item.sqlName.startsWith('layer_roads'), `sqlName=${item.sqlName}`)
    assert.equal(item.rowCap, 50000, 'rowCap 上限 50000')
    assert.equal(item.status, 'not_loaded')
    assert.equal(item.spatial, true)
    assert.equal(item.fields.find((f) => f.name === 'lanes').type, 'BIGINT')
    assert.equal(item.fields.find((f) => f.name === 'length').type, 'DOUBLE')
    assert.equal(item.fields.find((f) => f.name === 'built').type, 'TIMESTAMP')
    assert.equal(item.fields.find((f) => f.name === 'name').type, 'VARCHAR')
    assert.ok(item.tags.includes('OGC API'))

    const loaded = await mgr.servicesLoad(sid, { serviceId: item.id, bbox: [116, 39, 117, 40], zoom: 9 })
    assert.equal(loaded.service.status, 'loaded')
    assert.equal(loaded.service.cache.rowCount, 1)
    assert.deepEqual(loaded.service.cache.loadedBbox, [116, 39, 117, 40])
    const itemsCall = server.calls.find((c) => c.u.pathname.endsWith('/roads/items'))
    assert.ok(itemsCall)
    assert.equal(itemsCall.u.pathname, '/ogc/collections/roads/items')
    assert.equal(itemsCall.u.searchParams.get('f'), 'json')
    assert.equal(itemsCall.u.searchParams.get('bbox'), '116,39,117,40')
    assert.equal(itemsCall.u.searchParams.get('limit'), '1000')

    const rows = await mgr.query(sid, { sql: `SELECT name, lanes FROM ${item.sqlName}` })
    assert.equal(rows.rows[0][0], 'roads-1')
    assert.equal(Number(rows.rows[0][1]), 2)
    const geomRes = await mgr.query(sid, { sql: `SELECT * FROM ${item.sqlName}` })
    const geomIdx = geomRes.columns.findIndex((c) => c.isGeometry)
    assert.ok(geomIdx >= 0)
    assert.equal(JSON.parse(geomRes.rows[0][geomIdx]).coordinates[0], 116.4)

    // 仅支持非 WGS84 的 collection 被拒绝
    await assert.rejects(
      () => mgr.servicesAdd(sid, { url: OGC_URL, kind: 'ogc-api-features', layerId: 'blocked' }),
      (e) => e.code === 'SERVICE_UNSUPPORTED_CRS',
    )
    await assert.rejects(
      () => mgr.servicesAdd(sid, { url: OGC_URL, kind: 'ogc-api-features', layerId: 'missing' }),
      (e) => e.code === 'SERVICE_UNSUPPORTED',
    )
    await assert.rejects(
      () => mgr.servicesAdd(sid, { url: OGC_URL, kind: 'bad-kind', layerId: 'roads' }),
      (e) => e.code === 'PROTOCOL_UNSUPPORTED',
    )
    // rowCap 下限 100
    const other = await mgr.servicesAdd(sid, { url: OGC_URL, kind: 'ogc-api-features', layerId: 'roads', name: 'roads-lowcap', rowCap: 5 })
    assert.equal(other.service.rowCap, 100)
  } finally {
    await mgr.disposeAll()
  }
})

test('OGC API Features 适配器：同源 next 链接校验与跨域 next 忽略回退 offset 分页', async () => {
  const feat = (name) => ({ type: 'Feature', properties: { name }, geometry: { type: 'Point', coordinates: [116.4, 39.9] } })
  const now = () => 1_700_000_000_000
  const deadline = 1_700_000_030_000

  assert.equal(ogcCollectionsUrlOf('http://ogc.example.com/ogc/'), `${OGC_URL}/collections`)
  assert.equal(ogcCollectionsUrlOf(`${OGC_URL}/collections?f=json#x`), OGC_COLLECTIONS_URL)
  assert.equal(parseOgcCollections({ title: 'not collections' }), null)

  assert.equal(resolveSameOriginNext(`${OGC_COLLECTIONS_URL}/roads/items?f=json`, 'http://evil.example.com/next', OGC_COLLECTIONS_URL), null)
  assert.equal(resolveSameOriginNext(`${OGC_COLLECTIONS_URL}/roads/items?f=json`, 'https://ogc.example.com/next', OGC_COLLECTIONS_URL), null, '协议不同应拒绝')
  assert.equal(resolveSameOriginNext(`${OGC_COLLECTIONS_URL}/roads/items?f=json`, 'http://ogc.example.com:8080/next', OGC_COLLECTIONS_URL), null, '端口不同应拒绝')
  assert.equal(resolveSameOriginNext(`${OGC_COLLECTIONS_URL}/roads/items?f=json`, 'javascript:alert(1)', OGC_COLLECTIONS_URL), null)
  assert.equal(resolveSameOriginNext(`${OGC_COLLECTIONS_URL}/roads/items?f=json`, null, OGC_COLLECTIONS_URL), null)
  assert.equal(
    resolveSameOriginNext(`${OGC_COLLECTIONS_URL}/roads/items?f=json`, '/ogc/collections/roads/items?f=json&cursor=p2', OGC_COLLECTIONS_URL),
    `${OGC_COLLECTIONS_URL}/roads/items?f=json&cursor=p2`,
  )

  // 同源 next：跟随 cursor 链接
  const nextFetch = makeFetch((call) => {
    const u = call.u
    if (u.pathname !== '/ogc/collections/roads/items') return { throw: httpErr(404) }
    if (u.searchParams.get('cursor') === 'p2') return { json: { type: 'FeatureCollection', features: [feat('B')] } }
    return {
      json: {
        type: 'FeatureCollection',
        features: [feat('A')],
        links: [{ rel: 'next', href: `${OGC_COLLECTIONS_URL}/roads/items?f=json&cursor=p2` }],
      },
    }
  })
  const nextRes = await ogcFetchFeatures({ fetch: nextFetch.fetch, now }, {
    collectionsUrl: OGC_COLLECTIONS_URL, layerId: 'roads', rowCap: 10, bbox: [116, 39, 117, 40], deadline,
  })
  assert.deepEqual(nextRes.features.map((f) => f.properties.name), ['A', 'B'])
  assert.equal(nextFetch.calls.length, 2)
  assert.equal(nextFetch.calls[1].u.searchParams.get('cursor'), 'p2')
  assert.equal(nextFetch.calls[1].u.searchParams.get('offset'), null)
  assert.equal(nextRes.pagesFetched, 2)

  // 跨域 next：忽略并回退 offset 分页
  const crossFetch = makeFetch((call) => {
    const u = call.u
    if (u.pathname !== '/ogc/collections/roads/items') return { throw: httpErr(404) }
    const offset = Number(u.searchParams.get('offset') ?? 0)
    if (offset === 0) {
      return {
        json: {
          type: 'FeatureCollection',
          numberMatched: 3,
          features: [feat('A'), feat('B')],
          links: [{ rel: 'next', href: 'https://evil.example.com/steal?page=2' }],
        },
      }
    }
    return { json: { type: 'FeatureCollection', features: [feat('C')] } }
  })
  const crossRes = await ogcFetchFeatures({ fetch: crossFetch.fetch, now }, {
    collectionsUrl: OGC_COLLECTIONS_URL, layerId: 'roads', rowCap: 10, bbox: [116, 39, 117, 40], deadline,
  })
  assert.deepEqual(crossRes.features.map((f) => f.properties.name), ['A', 'B', 'C'])
  assert.equal(crossRes.serverMatched, 3)
  assert.ok((crossRes.warnings ?? []).some((w) => /跨域/.test(w)))
  assert.equal(crossFetch.calls.length, 2)
  assert.equal(crossFetch.calls[1].u.hostname, 'ogc.example.com')
  assert.equal(crossFetch.calls[1].u.searchParams.get('offset'), '2')
  assert.ok(crossFetch.calls.every((c) => c.u.hostname !== 'evil.example.com'))
})

// ---------------------------------------------------------------------------
// ArcGIS FeatureServer fixtures
// ---------------------------------------------------------------------------

const ARCGIS_SERVICE = 'http://arcgis.example.com/arcgis/rest/services/Parcels/FeatureServer'
const arcgisLayerMetaJson = {
  id: 0,
  name: 'Parcels',
  type: 'Feature Layer',
  geometryType: 'esriGeometryPolygon',
  objectIdField: 'OBJECTID',
  maxRecordCount: 2,
  supportedQueryFormats: 'JSON, geoJSON',
  capabilities: 'Query',
  fields: [
    { name: 'OBJECTID', type: 'esriFieldTypeOID' },
    { name: 'name', type: 'esriFieldTypeString' },
    { name: 'area', type: 'esriFieldTypeDouble' },
    { name: 'created', type: 'esriFieldTypeDate' },
    { name: 'geom', type: 'esriFieldTypeGeometry' },
  ],
}

function makeArcgisFetch() {
  let offsetQueries = []
  const rec = makeFetch((call) => {
    const u = call.u
    const p = u.searchParams
    if (u.pathname.endsWith('/FeatureServer')) {
      return {
        json: {
          layers: [
            { id: 0, name: 'Parcels', geometryType: 'esriGeometryPolygon', queryable: true },
            { id: 1, name: 'Tables', queryable: false },
          ],
        },
      }
    }
    if (u.pathname.endsWith('/FeatureServer/0')) return { json: arcgisLayerMetaJson }
    if (u.pathname.endsWith('/FeatureServer/0/query')) {
      const fmt = p.get('f')
      if (fmt === 'geojson') return { json: { error: { code: 400, message: 'geojson output not supported' } } }
      const offset = Number(p.get('resultOffset') ?? 0)
      offsetQueries.push(offset)
      if (offset === 0) {
        return {
          json: {
            features: [
              { attributes: { OBJECTID: 1, name: 'A', area: 10.5, created: 1700000000000 }, geometry: { x: 116.4, y: 39.9 } },
              { attributes: { OBJECTID: 2, name: 'B', area: 20, created: 1700000001000 }, geometry: { x: 116.5, y: 39.95 } },
            ],
            exceededTransferLimit: true,
          },
        }
      }
      if (offset === 2) {
        // 第 3 条新要素 + 重复 OID 2（跨页去重）
        return {
          json: {
            features: [
              { attributes: { OBJECTID: 3, name: 'C', area: 30, created: 1700000002000 }, geometry: { x: 116.6, y: 39.99 } },
              { attributes: { OBJECTID: 2, name: 'B', area: 20, created: 1700000001000 }, geometry: { x: 116.5, y: 39.95 } },
            ],
          },
        }
      }
      return { json: { features: [] } }
    }
    return { throw: httpErr(404, 'unexpected ' + call.url) }
  })
  return { ...rec, offsetQueries: () => [...offsetQueries] }
}

test('ArcGIS 适配器：URL 解析、探测、esriJSON 几何转换与图层元数据校验', () => {
  assert.equal(parseArcgisUrl('https://example.com/other/path'), null)
  const info = parseArcgisUrl(`${ARCGIS_SERVICE}/0?f=pjson`)
  assert.equal(info.serviceUrl, ARCGIS_SERVICE)
  assert.equal(info.layerIdFromUrl, '0')
  assert.equal(info.serverKind, 'FeatureServer')
  const mapInfo = parseArcgisUrl('http://example.com/arcgis/rest/services/Map/MapServer')
  assert.equal(mapInfo.serverKind, 'MapServer')
  assert.equal(mapInfo.layerIdFromUrl, undefined)
  assert.equal(arcgisLayerUrl(ARCGIS_SERVICE, 3), `${ARCGIS_SERVICE}/3`)

  const probe = parseArcgisProbe({ layers: [{ id: 0, name: 'Parcels', geometryType: 'esriGeometryPoint', queryable: true }] }, { serverKind: 'FeatureServer' })
  assert.equal(probe.kind, 'arcgis-featureserver')
  assert.equal(probe.layers[0].geometryType, 'Point')
  assert.equal(parseArcgisProbe({ error: { message: 'x' } }, { serverKind: 'FeatureServer' }), null)
  assert.equal(parseArcgisProbe({ foo: 1 }, { serverKind: 'FeatureServer' }), null)

  const meta = parseArcgisLayerMeta(arcgisLayerMetaJson, `${ARCGIS_SERVICE}/0`)
  assert.equal(meta.objectIdField, 'OBJECTID')
  assert.equal(meta.maxRecordCount, 2)
  assert.equal(meta.geometryType, 'esriGeometryPolygon')
  assert.deepEqual(meta.fields.map((f) => f.name), ['OBJECTID', 'name', 'area', 'created'])
  assert.equal(meta.fields.find((f) => f.name === 'created').type, 'TIMESTAMP')
  assert.equal(meta.fields.find((f) => f.name === 'created').sourceType, 'esriFieldTypeDate')
  assert.throws(() => parseArcgisLayerMeta({ capabilities: 'Update,Create', fields: [] }, `${ARCGIS_SERVICE}/0`), (e) => e.code === 'SERVICE_UNSUPPORTED')
  assert.throws(() => parseArcgisLayerMeta({ error: { message: 'Token Required' } }, `${ARCGIS_SERVICE}/0`), (e) => e.code === 'SERVICE_HTTP_ERROR' && /Token Required/.test(e.message))

  assert.deepEqual(esriGeometryToGeoJson({ x: 116, y: 39 }), { type: 'Point', coordinates: [116, 39] })
  assert.deepEqual(esriGeometryToGeoJson({ points: [[1, 2], [3, 4]] }), { type: 'MultiPoint', coordinates: [[1, 2], [3, 4]] })
  assert.deepEqual(esriGeometryToGeoJson({ paths: [[[0, 0], [1, 1]]] }), { type: 'LineString', coordinates: [[0, 0], [1, 1]] })
  assert.deepEqual(esriGeometryToGeoJson({ paths: [[[0, 0], [1, 1]], [[2, 2], [3, 3]]] }).type, 'MultiLineString')
  // 外环顺时针（负面积）→ 转 GeoJSON 逆时针（正面积），洞保持相反
  const outerCw = [[0, 0], [0, 10], [10, 10], [10, 0], [0, 0]]
  const holeCcw = [[2, 2], [8, 2], [8, 8], [2, 8], [2, 2]]
  const poly = esriGeometryToGeoJson({ rings: [outerCw, holeCcw] })
  assert.equal(poly.type, 'Polygon')
  assert.equal(poly.coordinates.length, 2)
  const signedArea = (ring) => ring.slice(0, -1).reduce((s, p, i) => s + p[0] * ring[i + 1][1] - ring[i + 1][0] * p[1], 0) / 2
  assert.ok(signedArea(poly.coordinates[0]) > 0, '外环应为逆时针（GeoJSON 右手法则）')
  assert.ok(signedArea(poly.coordinates[1]) < 0, '洞应为顺时针')
  assert.equal(esriGeometryToGeoJson({ rings: [[[0, 0], [0, 1]]] }), null)
  assert.equal(esriGeometryToGeoJson(null), null)
})

test('ArcGIS FeatureServer：f=geojson 失败回退 f=json esriJSON、分页去重、日期转换与缓存查询', async () => {
  const rec = makeArcgisFetch()
  const mgr = makeManager({ fetch: rec.fetch })
  try {
    const sid = 'arcgis-1'
    const probe = await mgr.servicesProbe({ url: ARCGIS_SERVICE })
    assert.equal(probe.kind, 'arcgis-featureserver')
    assert.equal(probe.layers.length, 2)
    assert.equal(probe.layers[0].id, '0')
    assert.equal(probe.layers[0].queryable, true)

    const added = await mgr.servicesAdd(sid, { url: ARCGIS_SERVICE, kind: 'arcgis-featureserver', layerId: '0', rowCap: 999999 })
    const item = added.service
    assert.equal(item.kind, 'arcgis-featureserver')
    assert.equal(item.sqlName, 'parcels')
    assert.equal(item.rowCap, 50000)
    assert.equal(item.status, 'not_loaded')
    assert.equal(item.spatial, true)
    assert.equal(item.geometryField, 'geom')
    assert.equal(item.fields.find((f) => f.name === 'area').type, 'DOUBLE')
    assert.ok(item.tags.includes('ArcGIS'))
    const session = mgr.peekSession(sid)
    const svc = session.services.get(item.id)
    assert.equal(svc.meta.objectIdField, 'OBJECTID')
    assert.equal(svc.meta.maxRecordCount, 2)
    assert.equal(svc.meta.layerUrl, `${ARCGIS_SERVICE}/0`)

    const loaded = await mgr.servicesLoad(sid, { serviceId: item.id, bbox: [116, 39, 117, 40], zoom: 11 })
    assert.equal(loaded.service.status, 'loaded')
    assert.equal(loaded.service.cache.rowCount, 3, '跨页重复 OID 应去重')
    assert.equal(loaded.service.cache.truncated, false)
    assert.deepEqual(loaded.service.cache.loadedBbox, [116, 39, 117, 40])

    const queryCalls = rec.calls.filter((c) => c.u.pathname.endsWith('/FeatureServer/0/query'))
    assert.ok(queryCalls.length >= 4)
    const first = queryCalls[0].u.searchParams
    assert.equal(first.get('f'), 'geojson')
    assert.equal(first.get('geometry'), '116,39,117,40')
    assert.equal(first.get('geometryType'), 'esriGeometryEnvelope')
    assert.equal(first.get('inSR'), '4326')
    assert.equal(first.get('outSR'), '4326')
    assert.equal(first.get('resultRecordCount'), '2')
    assert.equal(first.get('resultOffset'), null)
    assert.equal(first.get('returnGeometry'), 'true')
    assert.equal(first.get('outFields'), '*')
    const second = queryCalls[1].u.searchParams
    assert.equal(second.get('f'), 'json')
    assert.equal(second.get('resultOffset'), null)
    const third = queryCalls[2].u.searchParams
    assert.equal(third.get('f'), 'json')
    assert.equal(third.get('resultOffset'), '2')
    assert.deepEqual(rec.offsetQueries(), [0, 2, 4])

    const rows = await mgr.query(sid, { sql: `SELECT name, area, created FROM ${item.sqlName} ORDER BY name` })
    assert.equal(rows.rowCount, 3)
    assert.deepEqual(rows.rows.map((r) => r[0]), ['A', 'B', 'C'])
    assert.equal(Number(rows.rows[0][1]), 10.5)
    assert.equal(rows.rows[0][2], '2023-11-14T22:13:20.000Z', 'esriFieldTypeDate 毫秒时间戳应转 ISO 字符串')
    assert.equal(rows.rows[2][2], '2023-11-14T22:13:22.000Z')

    const geomRes = await mgr.query(sid, { sql: `SELECT * FROM ${item.sqlName} WHERE name = 'A'` })
    const geomIdx = geomRes.columns.findIndex((c) => c.isGeometry)
    assert.ok(geomIdx >= 0)
    const gj = JSON.parse(geomRes.rows[0][geomIdx])
    assert.equal(gj.type, 'Point')
    assert.deepEqual(gj.coordinates.slice(0, 2), [116.4, 39.9])
  } finally {
    await mgr.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// WMS fixtures
// ---------------------------------------------------------------------------

const WMS_URL = 'http://wms.example.com/geoserver/wms'
const wmsCaps130 = `<?xml version="1.0" encoding="UTF-8"?>
<WMS_Capabilities version="1.3.0" xmlns="http://www.opengis.net/wms">
  <Service><Name>WMS</Name><Title>Demo WMS</Title></Service>
  <Capability>
    <Layer>
      <Title>Root</Title>
      <CRS>EPSG:4326</CRS>
      <CRS>EPSG:3857</CRS>
      <EX_GeographicBoundingBox>
        <westBoundLongitude>-180</westBoundLongitude>
        <eastBoundLongitude>180</eastBoundLongitude>
        <southBoundLatitude>-90</southBoundLatitude>
        <northBoundLatitude>90</northBoundLatitude>
      </EX_GeographicBoundingBox>
      <Layer queryable="1">
        <Name>topp:states</Name>
        <Title>States</Title>
        <EX_GeographicBoundingBox>
          <westBoundLongitude>-125</westBoundLongitude>
          <eastBoundLongitude>-66</eastBoundLongitude>
          <southBoundLatitude>24</southBoundLatitude>
          <northBoundLatitude>50</northBoundLatitude>
        </EX_GeographicBoundingBox>
      </Layer>
      <Layer queryable="0">
        <Name>topp:base</Name>
        <Title>Base</Title>
      </Layer>
    </Layer>
  </Capability>
</WMS_Capabilities>`

const wmsCaps111 = `<?xml version="1.0" encoding="UTF-8"?>
<WMT_MS_Capabilities version="1.1.1">
  <Capability>
    <Layer>
      <Title>Root</Title>
      <SRS>EPSG:4326</SRS>
      <Layer queryable="1">
        <Name>topp:states</Name>
        <Title>States</Title>
        <SRS>EPSG:3857</SRS>
        <LatLonBoundingBox minx="-125" miny="24" maxx="-66" maxy="50"/>
      </Layer>
    </Layer>
  </Capability>
</WMT_MS_Capabilities>`

const wmsBody = {
  mapViewport3857: [12900000, 4800000, 13000000, 4900000],
  width: 800,
  height: 600,
  pixel: { x: 400, y: 300 },
}

test('WMS 适配器：Capabilities 1.3.0/1.1.1 解析与回退、GetFeatureInfo URL 构造、响应解析与 HTML 清洗', async () => {
  const parsed13 = parseWmsCapabilities(wmsCaps130)
  assert.equal(parsed13.kind, 'wms')
  assert.equal(parsed13.version, '1.3.0')
  assert.equal(parsed13.layers.length, 2)
  const states = parsed13.layers.find((l) => l.id === 'topp:states')
  assert.equal(states.title, 'States')
  assert.equal(states.queryable, true)
  assert.equal(states.crs, 'EPSG:3857')
  assert.equal(states.wms.queryable, true)
  assert.deepEqual(states.wms.bbox, [-125, 24, -66, 50])
  assert.ok(states.wms.crsList.includes('EPSG:4326') && states.wms.crsList.includes('EPSG:3857'))
  const base = parsed13.layers.find((l) => l.id === 'topp:base')
  assert.equal(base.queryable, false)
  assert.equal(base.wms.queryable, false)

  const parsed11 = parseWmsCapabilities(wmsCaps111)
  assert.equal(parsed11.version, '1.1.1')
  const states11 = parsed11.layers.find((l) => l.id === 'topp:states')
  assert.equal(states11.queryable, true)
  assert.equal(states11.crs, 'EPSG:3857')
  assert.deepEqual(states11.wms.bbox, [-125, 24, -66, 50])

  assert.equal(parseWmsCapabilities('<Foo/>'), null)
  assert.throws(
    () => parseWmsCapabilities('<ServiceExceptionReport><ServiceException>Bad layer</ServiceException></ServiceExceptionReport>'),
    (e) => e.code === 'PROBE_FAILED' && /Bad layer/.test(e.message),
  )

  // 1.3.0 失败自动回退 1.1.1
  const fallbackFetch = makeFetch((call) => {
    const v = call.u.searchParams.get('version')
    if (v === '1.3.0') return { throw: httpErr(404) }
    if (v === '1.1.1') return { body: wmsCaps111, contentType: 'text/xml' }
    return { throw: httpErr(400) }
  })
  const probed = await probeWms({ fetch: fallbackFetch.fetch, now: () => 0 }, WMS_URL)
  assert.equal(probed.version, '1.1.1')
  assert.equal(probed.layers.length, 1)
  assert.equal(probed.layers[0].wms.queryable, true)
  assert.equal(fallbackFetch.calls.length, 2)
  assert.equal(fallbackFetch.calls[0].u.searchParams.get('request'), 'GetCapabilities')
  assert.equal(fallbackFetch.calls[0].u.searchParams.get('version'), '1.3.0')
  assert.equal(fallbackFetch.calls[1].u.searchParams.get('version'), '1.1.1')

  // GetFeatureInfo URL：1.3.0 使用 I/J + CRS；1.1.1 使用 X/Y + SRS
  const svc130 = { url: WMS_URL, version: '1.3.0', layerId: 'topp:states', wmsOnly: true, wms: { queryable: true } }
  assert.throws(() => buildWmsGetFeatureInfoUrl({ ...svc130, wms: { queryable: false } }, { ...wmsBody, serviceId: 's1' }, 'application/json'), (e) => e.code === 'SERVICE_NOT_QUERYABLE')
  assert.throws(() => buildWmsGetFeatureInfoUrl(svc130, { ...wmsBody, serviceId: 's1', pixel: { x: 800, y: 10 } }, 'application/json'), (e) => e.code === 'INVALID_POINT')
  assert.throws(() => buildWmsGetFeatureInfoUrl(svc130, { ...wmsBody, serviceId: 's1', mapViewport3857: [1, 2, 3] }, 'application/json'), (e) => e.code === 'INVALID_POINT')
  assert.throws(() => buildWmsGetFeatureInfoUrl(svc130, { ...wmsBody, serviceId: 's1', width: 0 }, 'application/json'), (e) => e.code === 'INVALID_POINT')
  const u13 = new URL(buildWmsGetFeatureInfoUrl(svc130, { ...wmsBody, serviceId: 's1' }, 'application/json'))
  assert.equal(u13.searchParams.get('SERVICE'), 'WMS')
  assert.equal(u13.searchParams.get('VERSION'), '1.3.0')
  assert.equal(u13.searchParams.get('REQUEST'), 'GetFeatureInfo')
  assert.equal(u13.searchParams.get('LAYERS'), 'topp:states')
  assert.equal(u13.searchParams.get('QUERY_LAYERS'), 'topp:states')
  assert.equal(u13.searchParams.get('CRS'), 'EPSG:3857')
  assert.equal(u13.searchParams.get('SRS'), null)
  assert.equal(u13.searchParams.get('I'), '400')
  assert.equal(u13.searchParams.get('J'), '300')
  assert.equal(u13.searchParams.get('X'), null)
  assert.equal(u13.searchParams.get('Y'), null)
  assert.equal(u13.searchParams.get('BBOX'), '12900000,4800000,13000000,4900000')
  assert.equal(u13.searchParams.get('WIDTH'), '800')
  assert.equal(u13.searchParams.get('HEIGHT'), '600')
  assert.equal(u13.searchParams.get('INFO_FORMAT'), 'application/json')
  assert.equal(u13.searchParams.get('FEATURE_COUNT'), '10')
  assert.equal(u13.searchParams.get('FORMAT'), 'image/png')

  const svc111 = {
    url: `${WMS_URL}?SERVICE=WMS&REQUEST=GetCapabilities&token=abc`,
    version: '1.1.1',
    layerId: 'topp:states',
    wmsOnly: true,
    wms: { queryable: true },
  }
  const u11 = new URL(buildWmsGetFeatureInfoUrl(svc111, { ...wmsBody, serviceId: 's1' }, 'text/plain'))
  assert.equal(u11.searchParams.get('VERSION'), '1.1.1')
  assert.equal(u11.searchParams.get('SRS'), 'EPSG:3857')
  assert.equal(u11.searchParams.get('CRS'), null)
  assert.equal(u11.searchParams.get('X'), '400')
  assert.equal(u11.searchParams.get('Y'), '300')
  assert.equal(u11.searchParams.get('I'), null)
  assert.equal(u11.searchParams.get('J'), null)
  assert.equal(u11.searchParams.get('token'), 'abc', '非 WMS 参数应保留')
  assert.equal(u11.searchParams.get('token'), 'abc')
  assert.equal([...u11.searchParams.keys()].filter((k) => k.toLowerCase() === 'service').length, 1)

  // 响应解析：JSON 特征 / 纯文本 / HTML 清洗（去 script/style/标签/属性，保留文本）
  const jsonRes = parseWmsFeatureInfoResponse('application/json', JSON.stringify({ features: [{ properties: { STATE_NAME: 'Beijing', POP: 100 } }] }))
  assert.equal(jsonRes.kind, 'json')
  assert.equal(jsonRes.features[0].properties.STATE_NAME, 'Beijing')
  const textRes = parseWmsFeatureInfoResponse('text/plain', 'STATE_NAME=Beijing\nPOP=100')
  assert.equal(textRes.kind, 'text')
  assert.equal(textRes.wasHtml, undefined)
  assert.match(textRes.text, /STATE_NAME=Beijing/)
  const html = '<!doctype html><html><head><style>body{color:red}</style></head><body><h1>Layer</h1><script>alert(1)</script><img src=x onerror=alert(2)><p>STATE_NAME:&nbsp;Beijing &amp; <b>POP</b></p></body></html>'
  const htmlRes = parseWmsFeatureInfoResponse('text/html', html)
  assert.equal(htmlRes.kind, 'text')
  assert.equal(htmlRes.wasHtml, true)
  assert.ok(!/<script/i.test(htmlRes.text))
  assert.ok(!/onerror|alert\(/i.test(htmlRes.text))
  assert.ok(!/<img|<b>|style=/i.test(htmlRes.text))
  assert.match(htmlRes.text, /Layer/)
  assert.match(htmlRes.text, /STATE_NAME:\s*Beijing & POP/)
  assert.equal(parseWmsFeatureInfoResponse('application/json', '{not-json').kind, 'text')
  const longRes = parseWmsFeatureInfoResponse('text/plain', 'x'.repeat(200_000))
  assert.equal(longRes.truncated, true)
  assert.match(longRes.text, /已截断/)
})

test('WMS 服务：仅 GetFeatureInfo 点查（1.3.0 回退格式、HTML 清洗）、禁止整表加载与 SQL 查询', async () => {
  const wmsFetch = makeFetch((call) => {
    const p = call.u.searchParams
    const req = (p.get('request') ?? p.get('REQUEST') ?? '').toLowerCase()
    if (req === 'getcapabilities' || req === '') return { body: wmsCaps130, contentType: 'text/xml' }
    if (req === 'getfeatureinfo') {
      const info = p.get('info_format') ?? p.get('INFO_FORMAT') ?? ''
      if (info === 'application/json') return { body: '<!doctype html><html><body>login</body></html>', contentType: 'text/html' }
      if (info === 'application/geo+json') {
        return { json: { features: [{ properties: { STATE_NAME: 'Beijing', POP: 100 } }] } }
      }
      if (info === 'text/html') {
        return {
          body: '<!doctype html><html><body><h1>Layer</h1><script>alert(1)</script><img src=x onerror=alert(2)><p>STATE_NAME:&nbsp;Beijing</p></body></html>',
          contentType: 'text/html',
        }
      }
      return { body: 'STATE_NAME=Beijing', contentType: 'text/plain' }
    }
    return { throw: httpErr(404, 'unexpected ' + call.url) }
  })
  const mgr = makeManager({ fetch: wmsFetch.fetch })
  try {
    const sid = 'wms-1'
    const probe = await mgr.servicesProbe({ url: WMS_URL, kind: 'wms' })
    assert.equal(probe.kind, 'wms')
    assert.equal(probe.layers.length, 2)

    const added = await mgr.servicesAdd(sid, { url: WMS_URL, kind: 'wms', layerId: 'topp:states' })
    const item = added.service
    assert.equal(item.kind, 'wms')
    assert.equal(item.wmsOnly, true)
    assert.equal(item.spatial, false)
    assert.equal(item.status, 'not_loaded')
    assert.equal(item.features.supported, false)
    assert.ok(item.tags.includes('WMS 点查'))
    assert.ok(item.tags.includes('仅点查'))
    const svc = mgr.peekSession(sid).services.get(item.id)
    assert.equal(svc.wmsOnly, true)
    assert.equal(svc.version, '1.3.0')

    // 未声明 queryable=1 的图层拒绝添加
    await assert.rejects(
      () => mgr.servicesAdd(sid, { url: WMS_URL, kind: 'wms', layerId: 'topp:base' }),
      (e) => e.code === 'SERVICE_UNSUPPORTED',
    )
    await assert.rejects(
      () => mgr.servicesAdd(sid, { url: WMS_URL, kind: 'wms', layerId: 'missing' }),
      (e) => e.code === 'SERVICE_UNSUPPORTED',
    )

    // 禁止整表加载 / SQL 查询（诚实边界）
    await assert.rejects(
      () => mgr.servicesLoad(sid, { serviceId: item.id, bbox: [116, 39, 117, 40] }),
      (e) => e.code === 'SERVICE_UNSUPPORTED',
    )
    await assert.rejects(
      () => mgr.query(sid, { sql: `SELECT * FROM ${item.sqlName}` }),
      (e) => ['TABLE_NOT_ALLOWED', 'SQL_REJECTED', 'SQL_PARSE_ERROR'].includes(e.code),
    )

    // GetFeatureInfo 点查：application/json 返回 HTML → 回退到 application/geo+json 成功
    const res = await mgr.wmsQuery(sid, { serviceId: item.id, ...wmsBody })
    assert.equal(res.serviceId, item.id)
    assert.equal(res.kind, 'json')
    assert.equal(res.features[0].properties.STATE_NAME, 'Beijing')
    const gfiCalls = wmsFetch.calls.filter((c) => (c.u.searchParams.get('request') ?? c.u.searchParams.get('REQUEST') ?? '').toLowerCase() === 'getfeatureinfo')
    assert.equal(gfiCalls.length, 2)
    assert.equal(gfiCalls[0].u.searchParams.get('INFO_FORMAT'), 'application/json')
    assert.equal(gfiCalls[1].u.searchParams.get('INFO_FORMAT'), 'application/geo+json')
    assert.equal(gfiCalls[0].u.searchParams.get('CRS'), 'EPSG:3857')
    assert.equal(gfiCalls[0].u.searchParams.get('I'), '400')
    assert.equal(gfiCalls[0].u.searchParams.get('J'), '300')
    assert.equal(gfiCalls[0].u.searchParams.get('LAYERS'), 'topp:states')
    assert.equal(gfiCalls[0].u.searchParams.get('VERSION'), '1.3.0')

    // HTML 响应清洗（不返回可执行 HTML）
    const htmlRes = await mgr.wmsQuery(sid, { serviceId: item.id, ...wmsBody, infoFormat: 'text/html' })
    assert.equal(htmlRes.kind, 'text')
    assert.equal(htmlRes.wasHtml, true)
    assert.ok(!/script|onerror|alert\(|<img/i.test(htmlRes.text))
    assert.match(htmlRes.text, /Beijing/)

    const textRes = await mgr.wmsQuery(sid, { serviceId: item.id, ...wmsBody, infoFormat: 'text/plain' })
    assert.equal(textRes.kind, 'text')
    assert.equal(textRes.text, 'STATE_NAME=Beijing')

    await assert.rejects(() => mgr.wmsQuery(sid, { serviceId: item.id, ...wmsBody, pixel: { x: 900, y: 10 } }), (e) => e.code === 'INVALID_POINT')
    await assert.rejects(() => mgr.wmsQuery(sid, { serviceId: 'nope', ...wmsBody }), (e) => e.code === 'SERVICE_NOT_FOUND')
  } finally {
    await mgr.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// 缓存生命周期 / 并发 / 淘汰
// ---------------------------------------------------------------------------

test('服务缓存：15 分钟 TTL 软过期、视口变化提示、查询前自动加载与未加载报错', async () => {
  let clock = 1_700_000_000_000
  const server = makeOgcServer(['roads', 'other'])
  const mgr = makeManager({ fetch: server.fetch, now: () => clock })
  try {
    const sid = 'cache-1'
    const probe = await mgr.servicesProbe({ url: OGC_URL })
    assert.equal(probe.kind, 'ogc-api-features')
    assert.equal(probe.layers.length, 2)
    const added = await mgr.servicesAdd(sid, { url: OGC_URL, kind: 'ogc-api-features', layerId: 'roads', rowCap: 999999 })
    const item = added.service
    assert.equal(item.rowCap, 50000)
    assert.equal(item.status, 'not_loaded')
    assert.ok(item.sqlName.includes('roads'), `sqlName=${item.sqlName}`)

    // 未加载且无 viewport → SERVICE_NOT_LOADED
    await assert.rejects(
      () => mgr.query(sid, { sql: `SELECT COUNT(*) AS c FROM ${item.sqlName}` }),
      (e) => e.code === 'SERVICE_NOT_LOADED' && e.status === 400,
    )
    // 带 viewport 自动加载
    const q = await mgr.query(sid, { sql: `SELECT COUNT(*) AS c FROM ${item.sqlName}`, viewport: { bbox: [116, 39, 117, 40], zoom: 10 } })
    assert.equal(Number(q.rows[0][0]), 1)
    let cat = await mgr.catalog(sid)
    let svc = cat.services.find((s) => s.id === item.id)
    assert.equal(svc.status, 'loaded')
    assert.equal(svc.cache.stale, false)
    assert.equal(svc.cache.staleByViewport, false)
    assert.deepEqual(svc.cache.loadedBbox, [116, 39, 117, 40])

    // TTL 过期 → stale 软提示（不阻断查询）
    clock += 15 * 60_000 + 1
    cat = await mgr.catalog(sid)
    svc = cat.services.find((s) => s.id === item.id)
    assert.equal(svc.cache.stale, true)
    assert.ok(svc.tags.includes('可能过期'))
    const q2 = await mgr.query(sid, { sql: `SELECT COUNT(*) AS c FROM ${item.sqlName}` })
    assert.equal(Number(q2.rows[0][0]), 1)

    // 视口移出已加载范围 → staleByViewport=true；移回范围内 → false
    await mgr.query(sid, { sql: `SELECT COUNT(*) AS c FROM ${item.sqlName}`, viewport: { bbox: [0, 0, 1, 1] } })
    cat = await mgr.catalog(sid)
    svc = cat.services.find((s) => s.id === item.id)
    assert.equal(svc.cache.staleByViewport, true)
    assert.ok(svc.tags.includes('视口已变化'))
    await mgr.query(sid, { sql: `SELECT COUNT(*) AS c FROM ${item.sqlName}`, viewport: { bbox: [116.2, 39.2, 116.8, 39.8] } })
    cat = await mgr.catalog(sid)
    svc = cat.services.find((s) => s.id === item.id)
    assert.equal(svc.cache.staleByViewport, false)

    // 非法 bbox / 不存在的服务
    await assert.rejects(
      () => mgr.servicesLoad(sid, { serviceId: item.id, bbox: [120, 40, 110, 30] }),
      (e) => e.code === 'INVALID_BBOX',
    )
    await assert.rejects(
      () => mgr.servicesLoad(sid, { serviceId: 'nope', bbox: [116, 39, 117, 40] }),
      (e) => e.code === 'SERVICE_NOT_FOUND',
    )
  } finally {
    await mgr.disposeAll()
  }
})

test('服务缓存：single-flight 并发合并与并发加载上限 SERVICE_BUSY', async () => {
  const gates = new Map()
  const mkGate = () => {
    let resolve
    const promise = new Promise((r) => { resolve = r })
    return { promise, resolve }
  }
  const featureFor = (id) => ({
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: { name: `${id}-1`, lanes: 1 }, geometry: { type: 'Point', coordinates: [116.4, 39.9] } }],
  })
  const server = makeOgcServer(['a', 'b', 'c', 'd'], {
    onItems: async (call, id) => {
      const gate = gates.get(id)
      if (gate) await gate.promise
      return { json: featureFor(id) }
    },
  })
  const mgr = makeManager({ fetch: server.fetch })
  try {
    const sid = 'busy-1'
    const svcOf = {}
    for (const id of ['a', 'b', 'c', 'd']) {
      svcOf[id] = (await mgr.servicesAdd(sid, { url: OGC_URL, kind: 'ogc-api-features', layerId: id })).service
    }

    // single-flight：同服务并发加载只发起一次抓取
    const pA1 = mgr.servicesLoad(sid, { serviceId: svcOf.a.id, bbox: [116, 39, 117, 40] })
    const pA2 = mgr.servicesLoad(sid, { serviceId: svcOf.a.id, bbox: [116, 39, 117, 40] })
    const [rA1, rA2] = await Promise.all([pA1, pA2])
    assert.equal(rA1.service.status, 'loaded')
    assert.equal(rA2.service.status, 'loaded')
    assert.equal(server.calls.filter((c) => c.u.pathname.endsWith('/a/items')).length, 1)

    // 并发加载上限：b、c 均挂起 → d 报 SERVICE_BUSY
    const gateB = mkGate()
    const gateC = mkGate()
    gates.set('b', gateB)
    gates.set('c', gateC)
    const pB = mgr.servicesLoad(sid, { serviceId: svcOf.b.id, bbox: [116, 39, 117, 40] })
    while (!server.calls.some((c) => c.u.pathname.endsWith('/b/items'))) await sleep(5)
    const pC = mgr.servicesLoad(sid, { serviceId: svcOf.c.id, bbox: [116, 39, 117, 40] })
    while (!server.calls.some((c) => c.u.pathname.endsWith('/c/items'))) await sleep(5)
    const pC2 = mgr.servicesLoad(sid, { serviceId: svcOf.c.id, bbox: [116, 39, 117, 40] })
    await assert.rejects(
      () => mgr.servicesLoad(sid, { serviceId: svcOf.d.id, bbox: [116, 39, 117, 40] }),
      (e) => e.code === 'SERVICE_BUSY' && e.status === 409,
    )
    const catLoading = await mgr.catalog(sid)
    assert.equal(catLoading.services.find((s) => s.id === svcOf.b.id).status, 'loading')
    gateB.resolve()
    gateC.resolve()
    const [rB, rC, rC2] = await Promise.all([pB, pC, pC2])
    assert.equal(rB.service.status, 'loaded')
    assert.equal(rC.service.status, 'loaded')
    assert.equal(rC2.service.status, 'loaded')
    assert.equal(server.calls.filter((c) => c.u.pathname.endsWith('/c/items')).length, 1, 'c 的并发加载应合并为一次抓取')

    // 加载完成后可继续加载 d
    const rD = await mgr.servicesLoad(sid, { serviceId: svcOf.d.id, bbox: [116, 39, 117, 40] })
    assert.equal(rD.service.status, 'loaded')
  } finally {
    await mgr.disposeAll()
  }
})

test('服务缓存：超过 8 个缓存表按 LRU 淘汰最久未使用的服务并 DROP 旧缓存表', async () => {
  let clock = 1_700_000_000_000
  const ids = ['l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8']
  const server = makeOgcServer(ids)
  const mgr = makeManager({ fetch: server.fetch, now: () => clock })
  try {
    const sid = 'lru-1'
    const svcs = []
    for (const id of ids) {
      const added = (await mgr.servicesAdd(sid, { url: OGC_URL, kind: 'ogc-api-features', layerId: id })).service
      svcs.push(added)
      clock += 1000
      const loaded = await mgr.servicesLoad(sid, { serviceId: added.id, bbox: [116, 39, 117, 40] })
      assert.equal(loaded.service.status, 'loaded')
      clock += 1000
    }
    const session = mgr.peekSession(sid)
    const withCache = [...session.services.values()].filter((s) => s.cache)
    assert.equal(withCache.length, 8)
    assert.equal(session.services.get(svcs[0].id).cache, undefined, '最久未使用的 l0 应被淘汰')
    assert.ok(session.services.get(svcs[8].id).cache)
    let dropped = false
    try {
      await session.conn.queryInternal(`SELECT COUNT(*) FROM ${svcs[0].sqlName}`)
    } catch {
      dropped = true
    }
    assert.equal(dropped, true, '淘汰后旧缓存表应被 DROP')
    const cat = await mgr.catalog(sid)
    assert.equal(cat.services.find((s) => s.id === svcs[0].id).status, 'not_loaded')
    assert.equal(cat.services.find((s) => s.id === svcs[8].id).status, 'loaded')
  } finally {
    await mgr.disposeAll()
  }
})

test('SSRF 防护：内网/回环/云元数据地址与非 http(s) 协议在探测与抓取层均被拒绝', async () => {
  await assert.rejects(() => assertPublicHost('127.0.0.1'), (e) => e.code === 'SSRF_BLOCKED')
  await assert.rejects(() => assertPublicHost('10.1.2.3'), (e) => e.code === 'SSRF_BLOCKED')
  await assert.rejects(() => assertPublicHost('192.168.1.5'), (e) => e.code === 'SSRF_BLOCKED')
  await assert.rejects(() => assertPublicHost('169.254.169.254'), (e) => e.code === 'SSRF_BLOCKED')
  await assert.rejects(() => fetchData('http://127.0.0.1:9/x', { maxBytes: 100 }), (e) => e.code === 'SSRF_BLOCKED')
  await assert.rejects(() => fetchData('http://169.254.169.254/latest/meta-data', { maxBytes: 100 }), (e) => e.code === 'SSRF_BLOCKED')
  await assert.rejects(() => fetchData('ftp://example.com/x', { maxBytes: 100 }), (e) => e.code === 'INVALID_URL')
  await assert.rejects(() => fetchData('file:///etc/passwd', { maxBytes: 100 }), (e) => e.code === 'INVALID_URL')

  const mgr = makeManager()
  try {
    await assert.rejects(
      () => mgr.servicesProbe({ url: 'http://127.0.0.1:9/wfs', kind: 'wfs' }),
      (e) => e.code === 'SSRF_BLOCKED',
    )
    await assert.rejects(
      () => mgr.servicesProbe({ url: 'http://169.254.169.254/ogc' }),
      (e) => e.code === 'SSRF_BLOCKED',
    )
    await assert.rejects(
      () => mgr.servicesProbe({ url: 'file:///etc/passwd' }),
      (e) => e.code === 'INVALID_URL',
    )
    await assert.rejects(
      () => mgr.servicesProbe({ url: 'http://user:pass@example.com/wfs', kind: 'wfs' }),
      (e) => e.code === 'INVALID_URL',
    )
    await assert.rejects(
      () => mgr.servicesProbe({ url: 'not a url' }),
      (e) => e.code === 'INVALID_URL',
    )
  } finally {
    await mgr.disposeAll()
  }
})
