import axios from '@data-fair/lib-node/axios.js'
import type { AxiosRequestConfig, AxiosResponse } from 'axios'
import type { WFSConfig } from '#types'

export type WfsVersion = '1.0.0' | '1.1.0' | '2.0.0'

export type WfsClient = {
  version: WfsVersion
  /** Identifies the server and the credentials, to share cached capabilities */
  cacheKey: string
  url: (params: Record<string, string | number | undefined>) => string
  get: (url: string, config?: AxiosRequestConfig) => Promise<AxiosResponse>
}

export const createClient = (catalogConfig: WFSConfig, secrets: Record<string, string> = {}): WfsClient => {
  const version = (catalogConfig.version || '2.0.0') as WfsVersion
  const auth = catalogConfig.auth
  const headers: Record<string, string> = {}
  const queryParams: Record<string, string> = {}
  let customHeader: string | undefined

  switch (auth?.method) {
    case 'basic':
      headers.Authorization = 'Basic ' + Buffer.from(`${auth.username}:${secrets.password ?? ''}`).toString('base64')
      break
    case 'bearer':
      headers.Authorization = `Bearer ${secrets.token ?? ''}`
      break
    case 'apiKey':
      if (auth.location === 'query') {
        queryParams[auth.name] = secrets.apiKey ?? ''
      } else {
        headers[auth.name] = secrets.apiKey ?? ''
        customHeader = auth.name.toLowerCase()
      }
      break
  }

  const serverHost = new URL(catalogConfig.url).host

  return {
    version,
    cacheKey: JSON.stringify([catalogConfig.url, version, headers, queryParams]),
    url (params) {
      const url = new URL(catalogConfig.url)
      url.searchParams.set('service', 'WFS')
      url.searchParams.set('version', version)
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) url.searchParams.set(key, String(value))
      }
      for (const [key, value] of Object.entries(queryParams)) url.searchParams.set(key, value)
      return url.toString()
    },
    get (url, config = {}) {
      return axios.get(url, {
        ...config,
        headers: { ...headers, ...config.headers },
        // follow-redirects drops the Authorization header on a cross-host redirect, but not a custom api key header
        beforeRedirect: customHeader
          ? (options: any) => {
              if (options.host === serverHost) return
              for (const name of Object.keys(options.headers ?? {})) {
                if (name.toLowerCase() === customHeader) delete options.headers[name]
              }
            }
          : undefined
      })
    }
  }
}
