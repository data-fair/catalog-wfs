import axios from '@data-fair/lib-node/axios.js'
import type { AxiosRequestConfig, AxiosResponse } from 'axios'
import type { WFSConfig } from '#types'

export type WfsVersion = '1.0.0' | '1.1.0' | '2.0.0'

export type WfsClient = {
  version: WfsVersion
  /** Identifies the server, to share cached capabilities */
  cacheKey: string
  url: (params: Record<string, string | number | undefined>) => string
  get: (url: string, config?: AxiosRequestConfig) => Promise<AxiosResponse>
}

export const createClient = (catalogConfig: WFSConfig, _secrets: Record<string, string> = {}): WfsClient => {
  const version = (catalogConfig.version || '2.0.0') as WfsVersion

  return {
    version,
    cacheKey: JSON.stringify([catalogConfig.url, version]),
    url (params) {
      const url = new URL(catalogConfig.url)
      url.searchParams.set('service', 'WFS')
      url.searchParams.set('version', version)
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) url.searchParams.set(key, String(value))
      }
      return url.toString()
    },
    get (url, config = {}) {
      return axios.get(url, config)
    }
  }
}
