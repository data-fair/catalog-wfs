import dns from 'dns/promises'
import { URL } from 'url'
import type { WFSConfig } from '#types'
import type { WFSCapabilities } from './capabilities.ts'
import type { PrepareContext } from '@data-fair/types-catalogs'
import axios from '@data-fair/lib-node/axios.js'

import { parser } from './utils/parser.ts'

export default async ({ catalogConfig, capabilities }: PrepareContext<WFSConfig, WFSCapabilities>) => {
  if (!catalogConfig?.url) {
    throw new Error('The WFS service URL is required.')
  }

  const urlString = catalogConfig.url.trim()
  let url: URL
  try {
    url = new URL(urlString)
  } catch (err) {
    throw new Error('The provided URL is not valid.')
  }

  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Only HTTP and HTTPS protocols are allowed.')
  }

  try {
    const { address } = await dns.lookup(url.hostname, { family: 4 })
    const isPrivateIp =
      /^127\./.test(address) ||
      /^10\./.test(address) ||
      /^192\.168\./.test(address) ||
      /^169\.254\./.test(address) ||
      /^0\./.test(address) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(address)

    if (isPrivateIp) {
      throw new Error(`The URL is forbidden because it points to an internal network (${address}).`)
    }
  } catch (err: any) {
    if (err.message?.includes('forbidden')) throw err
    throw new Error(`Unable to resolve the address: ${url.hostname}`)
  }

  catalogConfig.url = url.toString()

  if (!catalogConfig.version) {
    catalogConfig.version = '2.0.0'
  }

  // Check connection
  const capabilitiesUrl = new URL(catalogConfig.url)
  capabilitiesUrl.searchParams.set('service', 'WFS')
  capabilitiesUrl.searchParams.set('version', catalogConfig.version)
  capabilitiesUrl.searchParams.set('request', 'GetCapabilities')

  let capsParsed
  try {
    const capsResponse = await axios.get(capabilitiesUrl.toString())
    capsParsed = parser.parse(capsResponse.data)
  } catch (error: any) {
    throw new Error(`Connection test failed: ${error.message}`)
  }

  if (!capsParsed.WFS_Capabilities) {
    throw new Error('The server is not a WFS server.')
  }

  return {
    catalogConfig
  }
}
