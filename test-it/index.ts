import type CatalogPlugin from '@data-fair/types-catalogs'
import { strict as assert } from 'node:assert'
import { it, describe, beforeEach } from 'node:test'
import fs from 'fs-extra'
import { logFunctions } from './test-utils.ts'

import plugin from '../index.ts'
const catalogPlugin: CatalogPlugin = plugin as CatalogPlugin

const catalogConfig = {
  url: 'https://geobretagne.fr/geoserver/ows',
  version: '2.0.0'
}

const secrets = {}
const tmpDir = './data/test/downloads'

const getResourceParams = {
  catalogConfig,
  secrets,
  resourceId: 'sdis29:accident_circulation_sdis29',
  importConfig: {},
  update: { metadata: true, schema: true },
  tmpDir,
  log: logFunctions
}

describe('catalog-wfs', () => {
  describe('prepare', () => {
    it('moves the secret of the authentication to the secrets and masks it', async () => {
      const config = { ...catalogConfig, auth: { method: 'apiKey', location: 'query', name: 'unused', apiKey: 'my-key' } }
      const prepared: any = await catalogPlugin.prepare({ catalogConfig: config, capabilities: [], secrets: {} })
      assert.equal(prepared.catalogConfig.auth.apiKey, '********')
      assert.deepEqual(prepared.secrets, { apiKey: 'my-key' })

      // saving again the masked config keeps the secret, switching to no authentication removes it
      const again = await catalogPlugin.prepare({ catalogConfig: prepared.catalogConfig, capabilities: [], secrets: prepared.secrets! })
      assert.deepEqual(again.secrets, { apiKey: 'my-key' })
      const none = await catalogPlugin.prepare({ catalogConfig: { ...catalogConfig, auth: { method: 'none' } }, capabilities: [], secrets: { ...prepared.secrets } })
      assert.deepEqual(none.secrets, {})
    })

    it('refuses an URL of the internal network', async () => {
      await assert.rejects(catalogPlugin.prepare({ catalogConfig: { url: 'http://127.0.0.1:8080/wfs' }, capabilities: [], secrets: {} }), /internal network/)
    })
  })

  describe('list', () => {
    it('should list FeatureTypes from WFS 2.0.0', async () => {
      const res = await catalogPlugin.list({
        catalogConfig,
        secrets,
        params: {}
      })

      assert.ok(res.count > 0, 'Should have FeatureTypes')
      assert.ok(res.results.length > 0)
      assert.ok(res.results.length > 0, 'Should have results')
    })

    it('should list FeatureTypes with search query', async () => {
      const res = await catalogPlugin.list({
        catalogConfig,
        secrets,
        params: { q: 'accident', currentFolderId: 'sdis29' }
      })

      assert.ok(res.results.length > 0, 'Should have results')
    })

    it('should paginate FeatureTypes', async () => {
      const res = await catalogPlugin.list({
        catalogConfig,
        secrets,
        params: { page: 1, size: 5 }
      })

      assert.ok(res.count > 0)
      assert.ok(res.results.length <= 5)
    })
  })

  describe('getResource', () => {
    beforeEach(async () => {
      await fs.ensureDir(tmpDir)
      await fs.emptyDir(tmpDir)
    })

    it('should download FeatureType as GeoJSON', async () => {
      const resource = await catalogPlugin.getResource({
        ...getResourceParams,
        resourceId: 'sdis29:accident_circulation_sdis29'
      })

      assert.ok(resource, 'Resource should exist')
      assert.ok(resource.filePath)
      assert.ok(resource.filePath.endsWith('.geojson') || resource.filePath.endsWith('.json'))

      const fileExists = await fs.pathExists(resource.filePath)
      assert.ok(fileExists, 'Downloaded file should exist')
    })
  })
})
