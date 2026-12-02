import http from 'node:http'
import type { AddressInfo } from 'node:net'

export type MockOptions = {
  features?: number
  crs?: 'EPSG:2154' | 'EPSG:3948' | 'EPSG:4326'
  outputFormats?: string[]
  /** standard, or a server that ignores startIndex, ignores every paging parameter, or announces no paging */
  paging?: 'standard' | 'ignoreStartIndex' | 'ignoreAll' | 'disabled'
  /** server side limit on the features per response */
  maxPageSize?: number
  /** GML written latitude first for EPSG:4326 */
  gmlLatLon?: boolean
  auth?: { header: string, value: string } | { query: string, value: string }
  getFeatureException?: boolean
  /** an empty body instead of an empty GeoJSON collection past the last feature, like MapServer */
  emptyBodyPastEnd?: boolean
  /** a hits response without numberOfFeatures / numberMatched */
  hitsWithoutCount?: boolean
  /** this GetFeature page (from 1) is an HTML page with a 200 status, like a maintenance page */
  htmlOnPage?: number
}

export type MockServer = {
  url: string
  requests: URL[]
  headers: http.IncomingHttpHeaders[]
  close: () => Promise<void>
}

const typeName = 'test:points'

const ftCoordinates = (i: number, crs: string) => {
  if (crs === 'EPSG:2154') return [100000 + i, 6800000 + i]
  if (crs === 'EPSG:3948') return [1300000 + i, 8300000 + i]
  return [-4 + i / 10000, 48 + i / 10000]
}

const capabilities = (version: string, opts: Required<Pick<MockOptions, 'crs' | 'outputFormats' | 'paging'>>) => {
  const code = opts.crs.replace('EPSG:', '')
  if (version === '1.0.0') {
    return `<?xml version="1.0"?>
<WFS_Capabilities version="1.0.0" xmlns="http://www.opengis.net/wfs">
  <Capability><Request><GetFeature><ResultFormat>${opts.outputFormats.map(f => `<${f}/>`).join('')}</ResultFormat></GetFeature></Request></Capability>
  <FeatureTypeList><FeatureType>
    <Name>${typeName}</Name><Title>Test points</Title><Abstract>Points for tests</Abstract>
    <Keywords>points, tests</Keywords>
    <SRS>EPSG:${code}</SRS>
    <LatLongBoundingBox minx="-5" miny="41" maxx="10" maxy="51"/>
  </FeatureType></FeatureTypeList>
</WFS_Capabilities>`
  }
  const values = opts.outputFormats.map(f => `<ows:Value>${f}</ows:Value>`).join('')
  const v2 = version === '2.0.0'
  return `<?xml version="1.0"?>
<wfs:WFS_Capabilities version="${version}" xmlns:wfs="http://www.opengis.net/wfs${v2 ? '/2.0' : ''}" xmlns:ows="http://www.opengis.net/ows${v2 ? '/1.1' : ''}" xmlns:xlink="http://www.w3.org/1999/xlink">
  <ows:OperationsMetadata>
    <ows:Operation name="GetFeature">
      <ows:Parameter name="outputFormat">${v2 ? `<ows:AllowedValues>${values}</ows:AllowedValues>` : values}</ows:Parameter>
    </ows:Operation>
    ${v2 ? `<ows:Constraint name="ImplementsResultPaging"><ows:NoValues/><ows:DefaultValue>${opts.paging === 'disabled' ? 'FALSE' : 'TRUE'}</ows:DefaultValue></ows:Constraint>` : ''}
  </ows:OperationsMetadata>
  <wfs:FeatureTypeList><wfs:FeatureType>
    <wfs:Name>${typeName}</wfs:Name><wfs:Title>Test points</wfs:Title><wfs:Abstract>Points for tests</wfs:Abstract>
    <ows:Keywords><ows:Keyword>points</ows:Keyword><ows:Keyword>tests</ows:Keyword></ows:Keywords>
    <wfs:${v2 ? 'DefaultCRS' : 'DefaultSRS'}>urn:ogc:def:crs:EPSG::${code}</wfs:${v2 ? 'DefaultCRS' : 'DefaultSRS'}>
    <ows:WGS84BoundingBox><ows:LowerCorner>-5 41</ows:LowerCorner><ows:UpperCorner>10 51</ows:UpperCorner></ows:WGS84BoundingBox>
    <wfs:MetadataURL xlink:href="http://127.0.0.1:1/metadata"/>
  </wfs:FeatureType></wfs:FeatureTypeList>
</wfs:WFS_Capabilities>`
}

const gmlFeature = (version: string, i: number, coordinates: number[], srsName: string) => {
  const point = version === '1.0.0'
    ? `<gml:Point srsName="${srsName}"><gml:coordinates>${coordinates.join(',')}</gml:coordinates></gml:Point>`
    : `<gml:Point srsName="${srsName}"><gml:pos>${coordinates.join(' ')}</gml:pos></gml:Point>`
  const member = version === '2.0.0' ? 'wfs:member' : 'gml:featureMember'
  return `<${member}><test:points gml:id="points.${i}">
    <gml:boundedBy><gml:Envelope srsName="${srsName}"><gml:lowerCorner>0 0</gml:lowerCorner></gml:Envelope></gml:boundedBy>
    <test:geom>${point}</test:geom>
    <test:id>${i}</test:id><test:code>0${i}</test:code><test:label xsi:nil="true"/>
  </test:points></${member}>`
}

export const startWfsMock = async (options: MockOptions = {}): Promise<MockServer> => {
  const opts = {
    features: 10,
    crs: 'EPSG:2154' as const,
    outputFormats: ['application/json', 'GML2'],
    paging: 'standard' as const,
    ...options
  }
  const requests: URL[] = []
  let featurePages = 0
  const headers: http.IncomingHttpHeaders[] = []

  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    requests.push(url)
    headers.push(req.headers)
    const param = (name: string) => [...url.searchParams.entries()].find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1]

    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: `http://localhost:${(server.address() as AddressInfo).port}/wfs?${url.searchParams}` })
      return res.end()
    }

    if (opts.auth) {
      const ok = 'header' in opts.auth ? req.headers[opts.auth.header.toLowerCase()] === opts.auth.value : param(opts.auth.query) === opts.auth.value
      if (!ok) {
        res.writeHead(401)
        return res.end('Unauthorized')
      }
    }

    const version = param('version') ?? '2.0.0'
    const request = param('request')
    if (request === 'GetCapabilities') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end(capabilities(version, opts))
    }
    if (request !== 'GetFeature') {
      res.writeHead(400)
      return res.end()
    }

    if (opts.getFeatureException && param('resultType') !== 'hits') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      return res.end('<ows:ExceptionReport xmlns:ows="http://www.opengis.net/ows/1.1"><ows:Exception exceptionCode="NoApplicableCode"><ows:ExceptionText>Feature type unavailable</ows:ExceptionText></ows:Exception></ows:ExceptionReport>')
    }

    if (param('resultType') === 'hits') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      if (opts.hitsWithoutCount) return res.end('<wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs"/>')
      const attr = version === '2.0.0' ? 'numberMatched' : 'numberOfFeatures'
      return res.end(`<wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs" ${attr}="${opts.features}"/>`)
    }

    if (++featurePages === opts.htmlOnPage) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end('<html><body>Maintenance</body></html>')
    }

    const ignoreStart = opts.paging !== 'standard'
    const ignoreLimit = opts.paging === 'ignoreAll'
    const start = ignoreStart ? 0 : Number(param('startIndex') ?? 0)
    // like the standard, WFS 1.x has no count parameter
    const requested = ignoreLimit ? undefined : Number(param(version === '2.0.0' ? 'count' : 'maxFeatures') ?? NaN)
    const limit = Math.min(Number.isNaN(requested) || requested === undefined ? Infinity : requested, opts.maxPageSize ?? Infinity)
    const end = Math.min(opts.features, start + limit)

    const requestedCrs = param('srsName') ? 'EPSG:4326' : opts.crs
    const outputFormat = param('outputFormat')
    const indexes = Array.from({ length: Math.max(0, end - start) }, (_, k) => start + k)

    if (outputFormat && /json/i.test(outputFormat)) {
      res.writeHead(200, { 'content-type': 'application/json' })
      if (opts.emptyBodyPastEnd && !indexes.length) return res.end()
      const features = indexes.map(i => ({ type: 'Feature', id: `points.${i}`, geometry: { type: 'Point', coordinates: ftCoordinates(i, requestedCrs) }, properties: { id: i } }))
      return res.end(JSON.stringify({ type: 'FeatureCollection', features, crs: { type: 'name', properties: { name: `urn:ogc:def:crs:EPSG::${requestedCrs.replace('EPSG:', '')}` } } }))
    }

    const srsName = version === '1.0.0' ? requestedCrs : (param('srsName') ?? `urn:ogc:def:crs:EPSG::${requestedCrs.replace('EPSG:', '')}`)
    const swap = requestedCrs === 'EPSG:4326' && opts.gmlLatLon
    res.writeHead(200, { 'content-type': 'application/gml+xml' })
    res.end(`<?xml version="1.0"?>
<wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs" xmlns:gml="http://www.opengis.net/gml" xmlns:test="http://test" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
${indexes.map(i => {
  const coordinates = ftCoordinates(i, requestedCrs)
  return gmlFeature(version, i, swap ? [coordinates[1], coordinates[0]] : coordinates, srsName)
}).join('\n')}
</wfs:FeatureCollection>`)
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/wfs`,
    requests,
    headers,
    close: () => new Promise(resolve => server.close(() => resolve()))
  }
}
