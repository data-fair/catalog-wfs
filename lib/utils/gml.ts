import { XMLParser } from 'fast-xml-parser'

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  // keep codes such as "01004" (INSEE, postal codes) as strings
  numberParseOptions: { leadingZeros: false, hex: false, eNotation: false }
})

const asArray = (value: any): any[] => value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]

const geometryTypes = new Set([
  'Point', 'LineString', 'Curve', 'LinearRing', 'Polygon', 'Surface',
  'MultiPoint', 'MultiLineString', 'MultiCurve', 'MultiPolygon', 'MultiSurface', 'MultiGeometry'
])

// state is shared by every nested context, to report the first srsName met
type Context = { dimension: number, state: { srsName?: string } }

const childContext = (node: any, context: Context): Context => {
  if (!node || typeof node !== 'object') return context
  const dimension = Number(node['@_srsDimension'] ?? node['@_dimension'])
  if (node['@_srsName'] && !context.state.srsName) context.state.srsName = node['@_srsName']
  return Number.isInteger(dimension) && dimension > 0 ? { ...context, dimension } : context
}

const nodeText = (node: any): string => {
  if (node === undefined || node === null) return ''
  if (typeof node === 'object') return String(node['#text'] ?? '')
  return String(node)
}

/** Positions of a gml:pos, gml:posList, gml:coordinates or GML2 gml:coord node, x and y only */
const readPositions = (node: any, context: Context): number[][] => {
  if (!node || typeof node !== 'object') return []
  context = childContext(node, context)
  if (node.posList !== undefined) {
    const ctx = childContext(node.posList, context)
    const values = nodeText(node.posList).trim().split(/\s+/).map(Number)
    const positions: number[][] = []
    for (let i = 0; i + 1 < values.length; i += ctx.dimension) positions.push([values[i], values[i + 1]])
    return positions
  }
  if (node.pos !== undefined) {
    return asArray(node.pos).map(pos => nodeText(pos).trim().split(/\s+/).map(Number).slice(0, 2))
  }
  if (node.coordinates !== undefined) {
    const coordinates = node.coordinates
    const cs = coordinates?.['@_cs'] ?? ','
    const ts = coordinates?.['@_ts'] ?? ' '
    return nodeText(coordinates).trim().split(ts === ' ' ? /\s+/ : ts)
      .map(tuple => tuple.split(cs).map(Number).slice(0, 2))
  }
  if (node.coord !== undefined) {
    return asArray(node.coord).map((c: any) => [Number(c.X), Number(c.Y)])
  }
  if (node.pointMember !== undefined || node.Point !== undefined) {
    return asArray(node.pointMember ?? node).flatMap((m: any) => asArray(m.Point).flatMap((p: any) => readPositions(p, context)))
  }
  return []
}

const readLine = (node: any, context: Context): number[][] => {
  context = childContext(node, context)
  // gml:Curve > gml:segments > gml:LineStringSegment (or gml:Arc...), concatenated
  if (node?.segments) {
    return Object.values(node.segments).flatMap((segments: any) => asArray(segments).flatMap(s => readLine(s, context)))
  }
  if (node?.LineString) return readLine(asArray(node.LineString)[0], context)
  return readPositions(node, context)
}

const readRing = (ringWrapper: any, context: Context): number[][] => {
  const ring = asArray(ringWrapper)[0]
  if (!ring) return []
  const ringNode = ring.LinearRing ?? ring.Ring
  if (ring.Ring) {
    // gml:Ring > gml:curveMember > gml:Curve | gml:LineString
    return asArray(ring.Ring.curveMember).flatMap((member: any) => readLine(member.Curve ?? member.LineString ?? member, context))
  }
  return readPositions(asArray(ringNode)[0], context)
}

const readPolygon = (node: any, context: Context): number[][][] => {
  context = childContext(node, context)
  // gml:Surface > gml:patches > gml:PolygonPatch
  if (node?.patches) return readPolygon(asArray(node.patches.PolygonPatch)[0], context)
  const exterior = node?.exterior ?? node?.outerBoundaryIs
  const interiors = asArray(node?.interior ?? node?.innerBoundaryIs)
  const rings = [readRing(exterior, context), ...interiors.map(interior => readRing(interior, context))]
  return rings.filter(ring => ring.length > 0)
}

const members = (node: any, singular: string, plural: string, types: string[]): any[] => {
  const wrappers = [...asArray(node?.[singular]), ...asArray(node?.[plural])]
  return wrappers.flatMap(wrapper => types.flatMap(type => asArray(wrapper?.[type])))
}

const readGeometry = (type: string, node: any, context: Context): any => {
  context = childContext(node, context)
  switch (type) {
    case 'Point': {
      const position = readPositions(node, context)[0]
      return position ? { type: 'Point', coordinates: position } : null
    }
    case 'LineString':
    case 'Curve':
    case 'LinearRing':
      return { type: 'LineString', coordinates: readLine(node, context) }
    case 'Polygon':
    case 'Surface':
      return { type: 'Polygon', coordinates: readPolygon(node, context) }
    case 'MultiPoint':
      return { type: 'MultiPoint', coordinates: members(node, 'pointMember', 'pointMembers', ['Point']).map(p => readPositions(p, context)[0]).filter(Boolean) }
    case 'MultiLineString':
    case 'MultiCurve':
      return {
        type: 'MultiLineString',
        coordinates: members(node, type === 'MultiCurve' ? 'curveMember' : 'lineStringMember', type === 'MultiCurve' ? 'curveMembers' : 'lineStringMembers', ['LineString', 'Curve'])
          .map(line => readLine(line, context))
      }
    case 'MultiPolygon':
    case 'MultiSurface':
      return {
        type: 'MultiPolygon',
        coordinates: members(node, type === 'MultiSurface' ? 'surfaceMember' : 'polygonMember', type === 'MultiSurface' ? 'surfaceMembers' : 'polygonMembers', ['Polygon', 'Surface'])
          .map(polygon => readPolygon(polygon, context))
      }
    case 'MultiGeometry': {
      const geometries = [...asArray(node?.geometryMember), ...asArray(node?.geometryMembers)].flatMap(wrapper =>
        Object.keys(wrapper ?? {}).filter(key => geometryTypes.has(key)).flatMap(key => asArray(wrapper[key]).map(g => readGeometry(key, g, context)))
      ).filter(Boolean)
      return { type: 'GeometryCollection', geometries }
    }
  }
  return null
}

const geometryTypeOf = (value: any): string | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return Object.keys(value).find(key => geometryTypes.has(key))
}

const propertyValue = (value: any): any => {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object') return value
  if (value['@_nil'] === 'true' || value['@_nil'] === true) return null
  if ('#text' in value) return value['#text']
  if (Object.keys(value).every(key => key.startsWith('@_'))) return null
  return value
}

const exceptionText = (parsed: any): string | undefined => {
  const report = parsed.ExceptionReport ?? parsed.ServiceExceptionReport
  if (!report) return undefined
  const exception = asArray(report.Exception ?? report.ServiceException)[0]
  const message = asArray(exception?.ExceptionText)[0] ?? exception
  return (typeof message === 'object' ? message['#text'] : message)?.toString().trim() || 'Unknown WFS exception'
}

export function convertGmlToGeoJson (gml: string): { type: 'FeatureCollection', features: any[], srsName?: string } {
  const parsed = parser.parse(gml)
  const exception = exceptionText(parsed)
  if (exception) throw new Error(`WFS exception: ${exception}`)

  const featureCollection = { type: 'FeatureCollection' as const, features: [] as any[], srsName: undefined as string | undefined }
  const rootKey = Object.keys(parsed).find(k => k.toLowerCase().includes('featurecollection'))
  if (!rootKey) {
    if (gml.trim()) throw new Error(`The server did not answer a feature collection: ${gml.trim().slice(0, 200)}`)
    return featureCollection
  }
  const root = parsed[rootKey]
  const context: Context = { dimension: 2, state: {} }

  // gml:featureMember and wfs:member hold one feature each, gml:featureMembers several
  const features: [string, any][] = []
  for (const key of ['member', 'featureMember', 'featureMembers']) {
    for (const wrapper of asArray(root[key])) {
      for (const typeName of Object.keys(wrapper ?? {})) {
        if (typeName.startsWith('@_') || typeName === 'boundedBy') continue
        for (const feature of asArray(wrapper[typeName])) features.push([typeName, feature])
      }
    }
  }

  for (const [, featureData] of features) {
    if (!featureData || typeof featureData !== 'object') continue
    const geomKey = Object.keys(featureData).find(key => !key.startsWith('@_') && key !== 'boundedBy' && geometryTypeOf(featureData[key]))

    let geometry = null
    if (geomKey) {
      const type = geometryTypeOf(featureData[geomKey])!
      geometry = readGeometry(type, asArray(featureData[geomKey][type])[0], context)
    }

    const properties: Record<string, any> = {}
    for (const [key, value] of Object.entries(featureData)) {
      if (key === geomKey || key === 'boundedBy' || key.startsWith('@_')) continue
      properties[key] = propertyValue(value)
    }

    featureCollection.features.push({ type: 'Feature', geometry, properties })
  }

  featureCollection.srsName = context.state.srsName ?? findEnvelopeSrsName(root)
  return featureCollection
}

const findEnvelopeSrsName = (root: any): string | undefined => {
  const envelope = root?.boundedBy?.Envelope ?? root?.boundedBy?.Box
  return envelope?.['@_srsName']
}
