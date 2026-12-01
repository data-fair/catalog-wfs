import memoize from 'memoizee'
import type { WfsClient } from './client.ts'
import type { Bbox } from './crs.ts'
import { parser } from './parser.ts'

export type WfsFeatureType = {
  name: string
  title?: string
  abstract?: string
  keywords?: string[]
  metadataUrls: string[]
  defaultCrs?: string
  wgs84Bbox?: Bbox
}

export type WfsCapabilities = {
  featureTypes: WfsFeatureType[]
  /** GetFeature output formats, in the order announced by the server */
  outputFormats: string[]
  /** false only when the server explicitly announces it does not implement paging */
  paging: boolean
}

const asArray = <T>(value: T | T[] | undefined | null): T[] => value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]

const text = (value: any): string | undefined => {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'object') return text(value['#text'] ?? value.href)
  return String(value)
}

const numbers = (value: any): number[] => (text(value) ?? '').trim().split(/\s+/).map(Number)

const parseBbox = (ft: any): Bbox | undefined => {
  const wgs84 = asArray(ft.WGS84BoundingBox)[0]
  let bbox: number[] | undefined
  if (wgs84) bbox = [...numbers(wgs84.LowerCorner), ...numbers(wgs84.UpperCorner)]
  const latLong = asArray(ft.LatLongBoundingBox)[0]
  if (!bbox && latLong) bbox = [latLong.minx, latLong.miny, latLong.maxx, latLong.maxy].map(Number)
  return bbox?.length === 4 && bbox.every(n => Number.isFinite(n)) ? bbox as Bbox : undefined
}

const operationParameterValues = (operation: any, name: string): string[] => {
  const parameter = asArray(operation?.Parameter).find((p: any) => p.name === name)
  if (!parameter) return []
  return asArray(parameter.AllowedValues?.Value ?? parameter.Value).map(text).filter((v): v is string => !!v)
}

export const parseCapabilities = (xml: string): WfsCapabilities | null => {
  const root = parser.parse(xml)?.WFS_Capabilities
  if (!root) return null

  const getFeatureOperation = asArray(root.OperationsMetadata?.Operation).find((op: any) => op.name === 'GetFeature')
  const outputFormats = operationParameterValues(getFeatureOperation, 'outputFormat')
  // WFS 1.0.0 lists the formats as empty elements: <ResultFormat><GML2/><JSON/></ResultFormat>
  const resultFormat = root.Capability?.Request?.GetFeature?.ResultFormat
  if (resultFormat && typeof resultFormat === 'object') outputFormats.push(...Object.keys(resultFormat))

  const constraints = [...asArray(root.OperationsMetadata?.Constraint), ...asArray(getFeatureOperation?.Constraint)]
  const pagingConstraint = constraints.find((c: any) => c.name === 'ImplementsResultPaging')
  const paging = text(pagingConstraint?.DefaultValue)?.toUpperCase() !== 'FALSE'

  const featureTypes = asArray(root.FeatureTypeList?.FeatureType).filter(Boolean).map((ft: any): WfsFeatureType => {
    // WFS 1.0.0 keywords are a single comma separated string
    const keywords = asArray(ft.Keywords)
      .flatMap((k: any) => typeof k === 'string' ? k.split(',') : asArray(k?.Keyword))
      .map(k => text(k)?.trim())
      .filter((k): k is string => !!k)
    const name = text(ft.Name) ?? ''
    for (const format of asArray(ft.OutputFormats?.Format).map(text)) {
      if (format && !outputFormats.includes(format)) outputFormats.push(format)
    }
    return {
      name,
      title: text(ft.Title) ?? name,
      abstract: text(ft.Abstract),
      keywords: keywords.length ? keywords : undefined,
      metadataUrls: asArray(ft.MetadataURL).map(text).filter((u): u is string => !!u),
      defaultCrs: text(ft.DefaultCRS ?? ft.DefaultSRS ?? asArray(ft.SRS)[0]),
      wgs84Bbox: parseBbox(ft)
    }
  }).filter(ft => ft.name)

  return { featureTypes, outputFormats, paging }
}

export const fetchCapabilities = async (client: WfsClient): Promise<WfsCapabilities> => {
  const response = await client.get(client.url({ request: 'GetCapabilities' }), { responseType: 'text' })
  const capabilities = parseCapabilities(response.data)
  if (!capabilities) throw new Error('The server is not a WFS server.')
  return capabilities
}

const cachedCapabilities = memoize((_cacheKey: string, client: WfsClient) => fetchCapabilities(client), {
  promise: true,
  maxAge: 10 * 60 * 1000,
  length: 1,
  primitive: true
})

export const getCapabilities = (client: WfsClient) => cachedCapabilities(client.cacheKey, client)

const jsonFormat = /^(application\/(geo\+)?json|application\/vnd\.geo\+json|geojson|json)(\s*;.*)?$/i

/**
 * Picks the GetFeature output format: GeoJSON when the server offers it, GML otherwise
 * (undefined lets the server use its default format, GML).
 */
export const pickOutputFormat = (formats: string[]): { format?: string, json: boolean } => {
  const json = formats.find(f => f.toLowerCase() === 'application/json') ?? formats.find(f => jsonFormat.test(f))
  if (json) return { format: json, json: true }
  return { format: formats.find(f => /gml/i.test(f)), json: false }
}
