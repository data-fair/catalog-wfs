import dns from 'dns/promises'
import { URL } from 'url'
import type { WFSConfig } from '#types'
import type { WFSCapabilities } from './capabilities.ts'
import type { PrepareContext } from '@data-fair/types-catalogs'

import { createClient } from './utils/client.ts'
import { fetchCapabilities } from './utils/wfs-capabilities.ts'

const MASK = '********'
const secretFields = { basic: 'password', bearer: 'token', apiKey: 'apiKey' } as const

export default async ({ catalogConfig, secrets }: PrepareContext<WFSConfig, WFSCapabilities>) => {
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

  // Move the secret of the chosen authentication method to the secrets and mask it in the config
  const auth = catalogConfig.auth
  const secretField = auth && auth.method !== 'none' ? secretFields[auth.method] : undefined
  for (const field of Object.values(secretFields)) {
    if (field !== secretField) delete secrets[field]
  }
  if (auth && secretField) {
    const value = (auth as Record<string, any>)[secretField]
    if (value === '') {
      delete secrets[secretField]
    } else if (value && value !== MASK) {
      secrets[secretField] = value
      ;(auth as Record<string, any>)[secretField] = MASK
    }
  }

  // Check connection
  try {
    await fetchCapabilities(createClient(catalogConfig, secrets))
  } catch (error: any) {
    if (error.message === 'The server is not a WFS server.') throw error
    throw new Error(`Connection test failed: ${error.message}`)
  }

  return {
    catalogConfig,
    secrets
  }
}
