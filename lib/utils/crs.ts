// Projections data-fair can reproject from the "crs" member of a geojson file, keep in sync with
// https://github.com/data-fair/data-fair/blob/master/api/contract/projections.js
const dataFairProjections = ['EPSG:27572', 'EPSG:2154', 'EPSG:5490', 'EPSG:3857', 'EPSG:4326', 'EPSG:32620']

/**
 * Normalizes the many spellings of a CRS found in WFS documents (EPSG:2154, urn:ogc:def:crs:EPSG::2154,
 * urn:x-ogc:def:crs:EPSG:6.9:2154, http://www.opengis.net/gml/srs/epsg.xml#2154,
 * http://www.opengis.net/def/crs/EPSG/0/2154, CRS84 variants) to "EPSG:<code>".
 */
export const normalizeCrs = (name: unknown): string | undefined => {
  if (typeof name !== 'string') return undefined
  const value = name.trim()
  if (/CRS:?84$/i.test(value)) return 'EPSG:4326'
  const match = value.match(/EPSG(?::[^:]*)?:+(\d+)$/i) ??
    value.match(/epsg\.xml#(\d+)$/i) ??
    value.match(/\/def\/crs\/EPSG\/[^/]*\/(\d+)$/i)
  return match ? `EPSG:${match[1]}` : undefined
}

export const isSupportedByDataFair = (crs: string | undefined) => !!crs && dataFairProjections.includes(crs)

/** The geojson "crs" member data-fair reads to reproject the geometries */
export const geojsonCrsMember = (crs: string) => ({
  type: 'name',
  properties: { name: `urn:ogc:def:crs:EPSG::${crs.replace('EPSG:', '')}` }
})

/**
 * Forms of srsName that WFS servers answer with a latitude/longitude axis order for a geographic CRS.
 * MapServer also answers lat/lon to a short "EPSG:4326" in WFS 1.1 while GeoServer answers lon/lat,
 * so this is only a fallback when the layer bounding box cannot tell.
 */
export const isLatLonSrsName = (srsName: string | undefined) => !!srsName && /^(urn:|https?:\/\/www\.opengis\.net\/def\/)/i.test(srsName)

export type Bbox = [number, number, number, number]

const firstPosition = (coordinates: any): number[] | undefined => {
  let current = coordinates
  while (Array.isArray(current) && Array.isArray(current[0])) current = current[0]
  return Array.isArray(current) && typeof current[0] === 'number' ? current : undefined
}

const geometryPositions = (geometry: any): number[][] => {
  if (!geometry) return []
  if (geometry.type === 'GeometryCollection') return (geometry.geometries ?? []).flatMap(geometryPositions)
  const position = firstPosition(geometry.coordinates)
  return position ? [position] : []
}

/**
 * Tells whether the features of a geographic CRS are written latitude first, by checking which axis
 * order puts their positions inside the layer WGS84 bounding box announced by the capabilities.
 * Returns undefined when both orders fit as well (e.g. a world-wide layer).
 */
export const detectLatLonFromBbox = (features: any[], bbox: Bbox | undefined): boolean | undefined => {
  if (!bbox) return undefined
  const [minX, minY, maxX, maxY] = bbox
  const marginX = Math.max((maxX - minX) * 0.05, 0.01)
  const marginY = Math.max((maxY - minY) * 0.05, 0.01)
  const inside = (x: number, y: number) => x >= minX - marginX && x <= maxX + marginX && y >= minY - marginY && y <= maxY + marginY
  let lonLat = 0
  let latLon = 0
  for (const feature of features.slice(0, 100)) {
    for (const [a, b] of geometryPositions(feature?.geometry)) {
      if (inside(a, b)) lonLat++
      if (inside(b, a)) latLon++
    }
  }
  if (latLon === lonLat) return undefined
  return latLon > lonLat
}

const swapPositions = (coordinates: any): any => {
  if (!Array.isArray(coordinates)) return coordinates
  if (typeof coordinates[0] === 'number') return [coordinates[1], coordinates[0], ...coordinates.slice(2)]
  return coordinates.map(swapPositions)
}

export const swapGeometryAxes = (geometry: any): any => {
  if (!geometry) return geometry
  if (geometry.type === 'GeometryCollection') return { ...geometry, geometries: geometry.geometries.map(swapGeometryAxes) }
  return { ...geometry, coordinates: swapPositions(geometry.coordinates) }
}
