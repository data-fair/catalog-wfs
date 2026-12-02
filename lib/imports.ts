import fs from 'fs-extra'
import pick from 'stream-json/filters/pick.js'
import streamArray from 'stream-json/streamers/stream-array.js'
import chain from 'stream-chain'
import path from 'path'
import type { Readable } from 'stream'

import axios from '@data-fair/lib-node/axios.js'
import type { ResponseType } from 'axios'
import type { CatalogPlugin, GetResourceContext, Resource } from '@data-fair/types-catalogs'
import type { WFSConfig } from '#types'

import { createClient, type WfsClient } from './utils/client.ts'
import { detectLatLonFromBbox, geojsonCrsMember, isLatLonSrsName, isSupportedByDataFair, normalizeCrs, swapGeometryAxes } from './utils/crs.ts'
import { convertGmlToGeoJson } from './utils/gml.ts'
import { parser } from './utils/parser.ts'
import { getCapabilities, pickOutputFormat, type WfsCapabilities, type WfsFeatureType } from './utils/wfs-capabilities.ts'

const PAGE_SIZE = 5000
// The first page is read entirely to find the CRS and the axis order before writing the file
const FIRST_PAGE_SIZE = 100

/**
 * Performs a GetFeature request, retried 3 times with an increasing delay (2s to 6s)
 * because some servers fail when the calls are chained too quickly. Client errors are not retried.
 */
const fetchPage = async (client: WfsClient, url: string, log: any, responseType: ResponseType, retries = 3) => {
  for (let i = 1; i <= retries; i++) {
    try {
      return await client.get(url, { responseType, timeout: 0 })
    } catch (error: any) {
      const status = error.status ?? error.response?.status
      if (i === retries || (status >= 400 && status < 500 && status !== 429)) throw error
      await log.warning(`Retry ${i}/${retries}: ${error.message}`)
      await new Promise(resolve => setTimeout(resolve, 2000 * i))
    }
  }
  throw new Error('unreachable')
}

const readStream = async (stream: Readable) => {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString()
}

// servers answer errors with an XML exception report, sometimes with a 200 status
const throwIfXml = async (response: any) => {
  if (!/xml/i.test(response.headers?.['content-type'] ?? '')) return
  convertGmlToGeoJson(await readStream(response.data))
  throw new Error('The server answered XML instead of GeoJSON')
}

/** Reads the features of a GeoJSON response stream, until the end or until onFeature returns false */
const streamFeatures = async (response: any, onFeature: (feature: any) => boolean) => {
  await throwIfXml(response)
  const stream: Readable = response.data
  await new Promise<void>((resolve, reject) => {
    let stopped = false
    // MapServer answers an empty body instead of an empty collection past the last feature
    let received = false
    stream.once('data', () => { received = true })
    const pipeline = chain([stream, pick.withParser({ filter: 'features' }), streamArray()])
    pipeline.on('data', ({ value }) => {
      if (stopped) return
      if (!onFeature(value)) {
        stopped = true
        pipeline.destroy()
        stream.destroy()
        resolve()
      }
    })
    pipeline.on('end', resolve)
    pipeline.on('error', (err: Error) => stopped || (!received && stream.readableEnded) ? resolve() : reject(err))
  })
}

const fingerprint = (feature: any) => feature?.id !== undefined ? `id:${feature.id}` : JSON.stringify(feature)

const resolveOrigin = async (metadataUrls: string[]) => {
  if (!metadataUrls.length) return undefined
  for (const url of metadataUrls) {
    try {
      const response = await axios.head(url)
      const contentType = (response.headers['content-type'] ?? '') as string
      if (contentType.includes('text/html')) return url
    } catch {}
  }
  // For stability and to ensure that we always get the same URL in case of a fallback,
  // we only keep URLs that do not contain any parameters (better chance of having HTML
  // rather than XML) and we sort them in alphabetical order.
  const noQuery = metadataUrls.filter(u => !u.includes('?')).sort((a, b) => a.localeCompare(b))
  return noQuery[0] ?? [...metadataUrls].sort((a, b) => a.localeCompare(b))[0]
}

const countFeatures = async (client: WfsClient, typeParams: Record<string, string>, log: any): Promise<number | 'unknown'> => {
  if (client.version === '1.0.0') return 'unknown'
  try {
    const response = await client.get(client.url({ request: 'GetFeature', resultType: 'hits', ...typeParams }), { responseType: 'text' })
    const collection = parser.parse(response.data).FeatureCollection
    const total = client.version === '2.0.0' ? collection.numberMatched : collection.numberOfFeatures
    const count = Number(total)
    return total === undefined || total === '' || !Number.isFinite(count) ? 'unknown' : count
  } catch (error: any) {
    await log.warning(`Error retrieving the total number of results: ${error.message}. The number of results is therefore unknown`)
    return 'unknown'
  }
}

export const getResource = async ({ resourceId, tmpDir, log, catalogConfig, secrets }: GetResourceContext<WFSConfig>): ReturnType<CatalogPlugin['getResource']> => {
  const client = createClient(catalogConfig, secrets)
  const version = client.version
  const featureTypeName = resourceId

  await log.step('Retrieving FeatureType metadata')

  let capabilities: WfsCapabilities | undefined
  let featureType: WfsFeatureType | undefined
  try {
    capabilities = await getCapabilities(client)
    featureType = capabilities.featureTypes.find(ft => ft.name === featureTypeName)
  } catch (error) {
    await log.warning(`Unable to retrieve metadata for ${featureTypeName}`)
  }
  const origin = await resolveOrigin(featureType?.metadataUrls ?? [])

  const typeParams: Record<string, string> = { [version === '2.0.0' ? 'typeNames' : 'typeName']: featureTypeName }

  const nbTotalResults = await countFeatures(client, typeParams, log)
  if (nbTotalResults !== 'unknown' && nbTotalResults <= 0) {
    await log.error('The source file does not contain any data.')
    throw new Error(`No data in the file to download (nbTotalResults = ${nbTotalResults})`)
  }
  if (nbTotalResults !== 'unknown') {
    await log.info(`Low estimate: ${nbTotalResults} results expected (some servers may cap the total count even though pagination is available)`)
  } else {
    await log.warning('The number of expected results cannot be estimated.')
  }

  await log.step('Retrieving data (GetFeature)')

  const { format: outputFormat, json } = pickOutputFormat(capabilities?.outputFormats ?? [])
  const paging = capabilities?.paging ?? true
  if (!paging) await log.warning('The server does not implement paging, all the data is requested at once.')

  // data-fair reprojects the projections it knows, the server is asked to reproject the others to WGS84
  const nativeCrs = normalizeCrs(featureType?.defaultCrs)
  const wgs84SrsName = version === '2.0.0' ? 'urn:ogc:def:crs:EPSG::4326' : 'EPSG:4326'
  let srsName: string | undefined
  if (nativeCrs && !isSupportedByDataFair(nativeCrs)) {
    srsName = wgs84SrsName
    await log.info(`The projection ${nativeCrs} is not supported by data-fair, the data is requested in WGS84 (EPSG:4326)`)
  }

  // without paging, the limit (count, maxFeatures) is still supported, but not the offset (startIndex)
  const pageUrl = (startIndex?: number, size?: number) => client.url({
    request: 'GetFeature',
    ...typeParams,
    outputFormat,
    srsName,
    startIndex,
    [version === '2.0.0' ? 'count' : 'maxFeatures']: size
  })

  // the crs member of a GeoJSON response often comes after the features, the whole first page is parsed
  const readFirstPage = async () => {
    const response = await fetchPage(client, pageUrl(paging ? 0 : undefined, FIRST_PAGE_SIZE), log, json ? 'stream' : 'text')
    if (!json) return convertGmlToGeoJson(response.data)
    await throwIfXml(response)
    const body = await readStream(response.data)
    if (!body) return { features: [] as any[], srsName: undefined }
    const collection = JSON.parse(body)
    return { features: (collection.features ?? []) as any[], srsName: collection.crs?.properties?.name as string | undefined }
  }

  const fetchFeatures = async (url: string, accept: (feature: any) => boolean) => {
    if (json) {
      await streamFeatures(await fetchPage(client, url, log, 'stream'), accept)
    } else {
      for (const feature of convertGmlToGeoJson((await fetchPage(client, url, log, 'text')).data).features) {
        if (!accept(feature)) break
      }
    }
  }

  const safeFileName = featureTypeName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .toLowerCase()
  const fileExtension = 'geojson'
  const destPath = path.join(tmpDir, `${safeFileName}.${fileExtension}`)

  try {
    let firstPage = await readFirstPage()
    let crs = normalizeCrs(firstPage.srsName) ?? (srsName ? 'EPSG:4326' : nativeCrs)
    if (crs && !isSupportedByDataFair(crs) && !srsName) {
      srsName = wgs84SrsName
      await log.info(`The projection ${crs} is not supported by data-fair, the data is requested in WGS84 (EPSG:4326)`)
      firstPage = await readFirstPage()
      crs = normalizeCrs(firstPage.srsName) ?? 'EPSG:4326'
    }

    let swapAxes = false
    if (crs === 'EPSG:4326') {
      const fallback = !json && version !== '1.0.0' && isLatLonSrsName(firstPage.srsName ?? srsName)
      swapAxes = detectLatLonFromBbox(firstPage.features, featureType?.wgs84Bbox) ?? fallback
      if (swapAxes) await log.info('The coordinates are written latitude first, they are swapped to longitude first')
    }

    const writer = fs.createWriteStream(destPath)
    writer.write('{"type":"FeatureCollection"')
    // WGS84 is the GeoJSON default, its crs member is only kept when the server wrote one (as before),
    // data-fair handles a geometry with a crs as a projected geometry
    if (crs && (crs !== 'EPSG:4326' || (json && firstPage.srsName))) {
      writer.write(`,"crs":${JSON.stringify(geojsonCrsMember(crs))}`)
    }
    writer.write(',"features":[')

    let nbResults = 0
    const writeFeature = (feature: any) => {
      if (swapAxes) feature = { ...feature, geometry: swapGeometryAxes(feature.geometry) }
      if (nbResults > 0) writer.write(',')
      writer.write(JSON.stringify(feature))
      nbResults++
    }

    if (!paging) {
      await fetchFeatures(pageUrl(), (feature) => { writeFeature(feature); return true })
    } else {
      firstPage.features.forEach(writeFeature)
      // a server ignoring startIndex answers the same page again
      let previousFirst = firstPage.features.length ? fingerprint(firstPage.features[0]) : undefined
      let pageResults = firstPage.features.length
      while (pageResults > 0) {
        pageResults = 0
        let repeated = false
        await fetchFeatures(pageUrl(nbResults, PAGE_SIZE), (feature) => {
          if (pageResults === 0) {
            const current = fingerprint(feature)
            if (current === previousFirst) {
              repeated = true
              return false
            }
            previousFirst = current
          }
          writeFeature(feature)
          pageResults++
          return true
        })
        if (repeated) {
          await log.warning('The server returned the same page again, it does not seem to support paging (startIndex). Stopping here.')
          break
        }
      }
    }

    writer.write(']}')
    await new Promise<void>((resolve, reject) => {
      writer.end((err: any) => err ? reject(err) : resolve())
    })
    if (nbResults === 0) {
      throw new Error('The source file does not contain any data.')
    }
    await log.info(`${nbResults} features retrieved`)
  } catch (error: any) {
    throw new Error(`Error retrieving data: ${error.message}`)
  }

  await log.info(`Resource ${featureTypeName} retrieved successfully`)

  return {
    id: resourceId,
    title: featureType?.title ?? featureTypeName,
    description: featureType?.abstract ?? '',
    filePath: destPath,
    format: fileExtension,
    ...(origin && { origin }),
    ...(featureType?.keywords && { keywords: featureType.keywords })
  } as Resource
}
