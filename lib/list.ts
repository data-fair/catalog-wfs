import type { CatalogPlugin, Folder, ListContext } from '@data-fair/types-catalogs'
import type { WFSConfig } from '#types'
import type { WFSCapabilities } from './capabilities.ts'
import { createClient } from './utils/client.ts'
import { getCapabilities, type WfsFeatureType } from './utils/wfs-capabilities.ts'

type ResourceList = Awaited<ReturnType<CatalogPlugin['list']>>['results']

export const list = async ({ catalogConfig, secrets, params }: ListContext<WFSConfig, WFSCapabilities>): ReturnType<CatalogPlugin['list']> => {
  let featureTypes: WfsFeatureType[]

  try {
    featureTypes = (await getCapabilities(createClient(catalogConfig, secrets))).featureTypes
  } catch (error: any) {
    console.error('Error retrieving FeatureTypes:', error.message)
    return { count: 0, results: [], path: [] }
  }

  const folders : Folder[] = []
  const folderIds = new Set<string>()
  const resources : ResourceList = []
  let parentId: string | undefined = params.currentFolderId ? params.currentFolderId + ':' : ''

  for (const feature of featureTypes) {
    if (feature.name.startsWith(parentId)) {
      const subName = feature.name.substring(parentId.length)
      const structure = subName.split(':')

      if (structure.length === 1) {
        const resourceList: ResourceList[number] = {
          id: feature.name,
          title: feature.title ?? 'unnamed',
          description: feature.abstract,
          format: 'geojson',
          type: 'resource'
        }
        resources.push(resourceList)
      } else if (structure.length > 1) {
        const folderId = `${parentId}${structure[0]}`
        if (!folderIds.has(folderId)) {
          const folder: Folder = {
            id: folderId,
            title: structure[0],
            type: 'folder'
          }
          folderIds.add(folderId)
          folders.push(folder)
        }
      }
    }
  }

  const pathFolder: Folder[] = []
  parentId = params.currentFolderId
  while (parentId && parentId !== '') {
    pathFolder.unshift({
      id: parentId,
      title: parentId.substring(parentId.lastIndexOf(':') + 1),
      type: 'folder'
    })
    parentId = parentId.substring(0, parentId.lastIndexOf(':'))
  }

  folders.sort((a, b) => (a.title ?? '').localeCompare(b.title ?? ''))
  resources.sort((a, b) => (a.title ?? '').localeCompare(b.title ?? ''))
  const listResults: (Folder | ResourceList[number])[] = [...folders, ...resources]

  let results = listResults

  if (params?.q) {
    const searchTerm = params.q.toLowerCase()
    results = (results as ResourceList).filter(item =>
      item.title?.toLowerCase().includes(searchTerm) ||
      ('description' in item && item.description?.toLowerCase().includes(searchTerm))
    )
  }

  const count = results.length

  if (params?.page && params?.size) {
    const page = Number(params.page)
    const size = Number(params.size)
    const startIndex = (page - 1) * size
    results = results.slice(startIndex, startIndex + size)
  }

  return {
    count,
    results,
    path: pathFolder
  }
}
