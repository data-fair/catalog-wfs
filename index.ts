import type CatalogPlugin from '@data-fair/types-catalogs'
import { configSchema, assertConfigValid, type WFSConfig } from '#types'
import { type WFSCapabilities, capabilities } from './lib/capabilities.ts'
import i18n from './lib/i18n.ts'

const plugin: CatalogPlugin<WFSConfig, WFSCapabilities> = {
  async prepare (context) {
    const prepare = (await import('./lib/prepare.ts')).default
    return prepare(context)
  },

  async list (context) {
    const { list } = await import('./lib/list.ts')
    return list(context)
  },

  async getResource (context) {
    const { getResource } = await import('./lib/imports.ts')
    return getResource(context)
  },

  metadata: {
    title: 'WFS',
    i18n,
    capabilities
  },

  configSchema,
  assertConfigValid
}
export default plugin
