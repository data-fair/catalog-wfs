import { strict as assert } from 'node:assert'
import { it, describe, before, after, afterEach } from 'node:test'
import fs from 'fs-extra'
import type CatalogPlugin from '@data-fair/types-catalogs'
import type { WFSConfig } from '#types'

import plugin from '../index.ts'
import { createClient } from '../lib/utils/client.ts'
import { normalizeCrs } from '../lib/utils/crs.ts'
import { convertGmlToGeoJson } from '../lib/utils/gml.ts'
import { startWfsMock, type MockOptions, type MockServer } from './wfs-mock.ts'

const catalogPlugin = plugin as CatalogPlugin
const tmpDir = './data/test/mock'

const createLog = () => {
  const messages: { level: string, msg: string }[] = []
  const record = (level: string) => async (msg: string) => { messages.push({ level, msg }) }
  return {
    messages,
    log: { step: record('step'), info: record('info'), warning: record('warning'), error: record('error'), task: async () => {}, progress: async () => {} }
  }
}

let server: MockServer | undefined
afterEach(async () => {
  await server?.close()
  server = undefined
})

const download = async (mockOptions: MockOptions, config: Partial<WFSConfig> = {}, secrets: Record<string, string> = {}) => {
  server = await startWfsMock(mockOptions)
  const { log, messages } = createLog()
  const resource = await catalogPlugin.getResource({
    catalogConfig: { url: server.url, ...config },
    secrets,
    resourceId: 'test:points',
    importConfig: {},
    update: { metadata: true, schema: true },
    tmpDir,
    log: log as any
  })
  const geojson = await fs.readJson(resource.filePath)
  const getFeatures = server.requests.filter(r => r.searchParams.get('request') === 'GetFeature' && !r.searchParams.get('resultType'))
  return { resource, geojson, messages, getFeatures }
}

const ids = (geojson: any) => geojson.features.map((f: any) => f.properties.id)
const range = (n: number) => Array.from({ length: n }, (_, i) => i)

describe('catalog-wfs with a mock server', () => {
  before(async () => {
    await fs.ensureDir(tmpDir)
    await fs.emptyDir(tmpDir)
  })
  after(async () => { await fs.remove(tmpDir) })

  describe('pagination', () => {
    it('pages with count and startIndex in WFS 2.0, even when the server caps the page size', async () => {
      const { geojson, getFeatures, resource } = await download({ features: 2500, maxPageSize: 1000 })
      assert.deepEqual(ids(geojson), range(2500))
      assert.ok(getFeatures.every(r => r.searchParams.has('count') && !r.searchParams.has('maxFeatures')))
      assert.deepEqual(getFeatures.map(r => r.searchParams.get('startIndex')), ['0', '100', '1100', '2100', '2500'])
      assert.equal(resource.title, 'Test points')
      assert.deepEqual(resource.keywords, ['points', 'tests'])
    })

    it('pages with maxFeatures and startIndex in WFS 1.1', async () => {
      const { geojson, getFeatures } = await download({ features: 300 }, { version: '1.1.0' })
      assert.deepEqual(ids(geojson), range(300))
      assert.ok(getFeatures.every(r => r.searchParams.has('maxFeatures') && !r.searchParams.has('count')))
      assert.ok(getFeatures.every(r => r.searchParams.get('typeName') === 'test:points'))
    })

    it('stops on the empty body a server answers past the last feature', async () => {
      const { geojson } = await download({ features: 111, emptyBodyPastEnd: true }, { version: '1.1.0' })
      assert.deepEqual(ids(geojson), range(111))
    })

    it('reports an empty layer answered with an empty body', async () => {
      await assert.rejects(download({ features: 0, emptyBodyPastEnd: true }, { version: '1.0.0' }), /does not contain any data/)
    })

    it('imports everything when the server does not give the number of results', async () => {
      const { geojson, messages } = await download({ features: 300, hitsWithoutCount: true }, { version: '1.1.0' })
      assert.deepEqual(ids(geojson), range(300))
      assert.ok(messages.some(m => m.level === 'warning' && m.msg.includes('cannot be estimated')))
    })

    it('fails instead of truncating when a GML page is not a feature collection', async () => {
      await assert.rejects(download({ features: 300, outputFormats: ['GML2'], htmlOnPage: 2 }, { version: '1.0.0' }), /did not answer a feature collection/)
    })

    it('pages in WFS 1.0 and reads its capabilities format', async () => {
      const { geojson, resource } = await download({ features: 150, outputFormats: ['GML2', 'JSON'] }, { version: '1.0.0' })
      assert.deepEqual(ids(geojson), range(150))
      assert.deepEqual(resource.keywords, ['points', 'tests'])
    })

    it('stops when the server ignores startIndex instead of looping forever', async () => {
      const { geojson, messages } = await download({ features: 300, paging: 'ignoreStartIndex' })
      assert.deepEqual(ids(geojson), range(100))
      assert.ok(messages.some(m => m.level === 'warning' && m.msg.includes('same page again')))
    })

    it('does not duplicate features when the server ignores every paging parameter', async () => {
      const { geojson } = await download({ features: 300, paging: 'ignoreAll' })
      assert.deepEqual(ids(geojson), range(300))
    })

    it('requests everything at once when the server announces no paging', async () => {
      const { geojson, getFeatures } = await download({ features: 300, paging: 'disabled' })
      assert.deepEqual(ids(geojson), range(300))
      assert.ok(getFeatures.every(r => !r.searchParams.has('startIndex')))
      assert.equal(getFeatures.at(-1)!.searchParams.has('count'), false)
    })
  })

  describe('projections', () => {
    it('keeps a projection data-fair supports and writes it in the crs member', async () => {
      const { geojson, getFeatures } = await download({ crs: 'EPSG:2154' })
      assert.equal(geojson.crs.properties.name, 'urn:ogc:def:crs:EPSG::2154')
      assert.deepEqual(geojson.features[1].geometry.coordinates, [100001, 6800001])
      assert.ok(getFeatures.every(r => !r.searchParams.has('srsName')))
    })

    it('asks the server for WGS84 when data-fair does not support the projection', async () => {
      const { geojson, getFeatures } = await download({ crs: 'EPSG:3948' })
      assert.equal(geojson.crs.properties.name, 'urn:ogc:def:crs:EPSG::4326')
      assert.deepEqual(geojson.features[0].geometry.coordinates, [-4, 48])
      assert.ok(getFeatures.every(r => r.searchParams.get('srsName') === 'urn:ogc:def:crs:EPSG::4326'))
    })

    it('swaps GML coordinates written latitude first', async () => {
      const { geojson, messages } = await download({ features: 20, crs: 'EPSG:4326', outputFormats: ['application/gml+xml; version=3.2'], gmlLatLon: true })
      assert.equal(geojson.crs, undefined)
      assert.deepEqual(geojson.features[10].geometry.coordinates, [-3.999, 48.001])
      assert.ok(messages.some(m => m.msg.includes('swapped')))
    })

    it('keeps GML coordinates written longitude first', async () => {
      const { geojson } = await download({ features: 20, crs: 'EPSG:4326', outputFormats: ['GML2'] }, { version: '1.0.0' })
      assert.deepEqual(geojson.features[10].geometry.coordinates, [-3.999, 48.001])
    })

    it('writes the crs of a GML response in a projected CRS', async () => {
      const { geojson } = await download({ crs: 'EPSG:2154', outputFormats: ['text/xml; subtype=gml/3.1.1'] }, { version: '1.1.0' })
      assert.equal(geojson.crs.properties.name, 'urn:ogc:def:crs:EPSG::2154')
      assert.deepEqual(geojson.features[2].geometry.coordinates, [100002, 6800002])
    })

    it('normalizes the spellings of a CRS', () => {
      assert.equal(normalizeCrs('EPSG:2154'), 'EPSG:2154')
      assert.equal(normalizeCrs('urn:ogc:def:crs:EPSG::2154'), 'EPSG:2154')
      assert.equal(normalizeCrs('urn:x-ogc:def:crs:EPSG:6.9:2154'), 'EPSG:2154')
      assert.equal(normalizeCrs('http://www.opengis.net/gml/srs/epsg.xml#2154'), 'EPSG:2154')
      assert.equal(normalizeCrs('http://www.opengis.net/def/crs/EPSG/0/2154'), 'EPSG:2154')
      assert.equal(normalizeCrs('urn:ogc:def:crs:OGC:1.3:CRS84'), 'EPSG:4326')
      assert.equal(normalizeCrs('unknown'), undefined)
    })
  })

  describe('formats', () => {
    it('recognizes a GeoJSON output format announced with a subtype', async () => {
      const { getFeatures } = await download({ outputFormats: ['application/gml+xml; version=3.2', 'application/json; subtype=geojson'] })
      assert.ok(getFeatures.every(r => r.searchParams.get('outputFormat') === 'application/json; subtype=geojson'))
    })

    it('reads GML properties without the envelope and keeps leading zeros', async () => {
      const { geojson } = await download({ outputFormats: ['GML2'] }, { version: '1.0.0' })
      assert.deepEqual(geojson.features[1].properties, { id: 1, code: '01', label: null })
    })

    it('reports the exception of a server answering an error with a 200 status', async () => {
      for (const outputFormats of [['application/json'], ['GML2']]) {
        await assert.rejects(download({ getFeatureException: true, outputFormats }), /Feature type unavailable/)
        await server?.close()
        server = undefined
      }
    })

    it('converts GML 3 polygons with holes, multi geometries and 3D positions', () => {
      const gml = `<wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs/2.0" xmlns:gml="http://www.opengis.net/gml/3.2" xmlns:t="http://t">
        <wfs:member><t:a><t:geom><gml:Polygon srsName="urn:ogc:def:crs:EPSG::2154" srsDimension="3">
          <gml:exterior><gml:LinearRing><gml:posList>0 0 1 10 0 1 10 10 1 0 0 1</gml:posList></gml:LinearRing></gml:exterior>
          <gml:interior><gml:LinearRing><gml:posList>2 2 1 3 2 1 3 3 1 2 2 1</gml:posList></gml:LinearRing></gml:interior>
        </gml:Polygon></t:geom></t:a></wfs:member>
        <wfs:member><t:a><t:geom><gml:MultiSurface><gml:surfaceMember><gml:Polygon><gml:exterior><gml:LinearRing><gml:posList>0 0 1 0 1 1 0 0</gml:posList></gml:LinearRing></gml:exterior></gml:Polygon></gml:surfaceMember><gml:surfaceMember><gml:Polygon><gml:exterior><gml:LinearRing><gml:posList>5 5 6 5 6 6 5 5</gml:posList></gml:LinearRing></gml:exterior></gml:Polygon></gml:surfaceMember></gml:MultiSurface></t:geom></t:a></wfs:member>
        <wfs:member><t:a><t:geom><gml:MultiCurve><gml:curveMember><gml:LineString><gml:posList>0 0 1 1</gml:posList></gml:LineString></gml:curveMember></gml:MultiCurve></t:geom></t:a></wfs:member>
      </wfs:FeatureCollection>`
      const result = convertGmlToGeoJson(gml)
      assert.equal(result.srsName, 'urn:ogc:def:crs:EPSG::2154')
      assert.deepEqual(result.features[0].geometry, { type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, 10], [0, 0]], [[2, 2], [3, 2], [3, 3], [2, 2]]] })
      assert.equal(result.features[1].geometry.type, 'MultiPolygon')
      assert.equal(result.features[1].geometry.coordinates.length, 2)
      assert.deepEqual(result.features[2].geometry, { type: 'MultiLineString', coordinates: [[[0, 0], [1, 1]]] })
    })
  })

  describe('authentication', () => {
    const cases: [string, MockOptions['auth'], WFSConfig['auth'], Record<string, string>][] = [
      ['basic', { header: 'authorization', value: 'Basic ' + Buffer.from('user:pass').toString('base64') }, { method: 'basic', username: 'user', password: '********' }, { password: 'pass' }],
      ['bearer', { header: 'authorization', value: 'Bearer tok' }, { method: 'bearer', token: '********' }, { token: 'tok' }],
      ['api key header', { header: 'X-API-Key', value: 'k' }, { method: 'apiKey', location: 'header', name: 'X-API-Key', apiKey: '********' }, { apiKey: 'k' }],
      ['api key query', { query: 'apikey', value: 'k' }, { method: 'apiKey', location: 'query', name: 'apikey', apiKey: '********' }, { apiKey: 'k' }]
    ]
    for (const [name, mockAuth, auth, secrets] of cases) {
      it(`authenticates every request with ${name}`, async () => {
        const { geojson, resource } = await download({ auth: mockAuth }, { auth }, secrets)
        assert.equal(geojson.features.length, 10)
        assert.equal(resource.title, 'Test points')
        assert.ok(server!.requests.length >= 4)
      })
    }

    it('fails without the credentials', async () => {
      await assert.rejects(download({ auth: { header: 'authorization', value: 'Bearer tok' } }), /401/)
    })

    it('lists the feature types with the credentials', async () => {
      server = await startWfsMock({ auth: { query: 'apikey', value: 'k' } })
      const catalogConfig = { url: server.url, auth: { method: 'apiKey', location: 'query', name: 'apikey', apiKey: '********' } }
      const res = await catalogPlugin.list({ catalogConfig, secrets: { apiKey: 'k' }, params: { currentFolderId: 'test' } })
      assert.deepEqual(res.results.map(r => r.id), ['test:points'])
    })

    it('does not send an api key header to another host after a redirect', async () => {
      server = await startWfsMock()
      const client = createClient({ url: server.url.replace('/wfs', '/redirect'), auth: { method: 'apiKey', location: 'header', name: 'X-API-Key', apiKey: '********' } }, { apiKey: 'k' })
      await client.get(client.url({ request: 'GetCapabilities' }))
      assert.equal(server.headers[0]['x-api-key'], 'k')
      assert.equal(server.headers[1].host?.startsWith('localhost'), true)
      assert.equal(server.headers[1]['x-api-key'], undefined)
    })
  })
})
