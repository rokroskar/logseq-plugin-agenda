import { BACKGROUND_COLOR, DEFAULT_BG_COLOR_NAME } from '@/constants/agenda'
import type { AgendaEntityPage } from '@/types/entity'
import type { AgendaProject } from '@/types/project'

import { getDbPages, isDbGraph } from './dbGraph'

/**
 * lower case names of favorite pages
 * file graphs return page names, DB graphs return page entities
 */
export const getFavoritePageNames = async (): Promise<string[]> => {
  const favorites = ((await logseq.App.getCurrentGraphFavorites()) || []) as unknown[]
  if (!Array.isArray(favorites)) return []
  return favorites
    .map((favorite) => {
      if (typeof favorite === 'string') return favorite
      const page = favorite as { name?: string; title?: string; originalName?: string } | null
      return page?.name ?? page?.title ?? page?.originalName
    })
    .filter((name): name is string => Boolean(name))
    .map((name) => name.toLocaleLowerCase())
}

export const getAllProjects = async () => {
  const favoritePages = await getFavoritePageNames()
  const pages: AgendaEntityPage[] = (await isDbGraph())
    ? await getDbPages()
    : ((await logseq.Editor.getAllPages()) || []).map((page) => ({
        ...page,
        isJournal: page['journal?'],
      }))
  const _pages = pages?.map((page) => transformPageToProject(page, favoritePages))
  const unFavoritePages = _pages?.filter((page) => !page.isFavorite)

  return [
    ...favoritePages.map((pageName) => {
      return _pages?.find((p) => p.originalName?.toLocaleLowerCase() === pageName)
    }),
    ...unFavoritePages,
  ].filter(Boolean)
}

export const transformPageToProject = (page: AgendaEntityPage, favoritePages: string[]): AgendaProject => {
  // query 查询的 properties 属性名为原始值
  // getAllPage 查询的 properties 属性名为会转为驼峰
  const originalColor = page.properties?.['agenda-color'] || page.properties?.agendaColor
  const colorName = originalColor || DEFAULT_BG_COLOR_NAME
  const bgColor = BACKGROUND_COLOR[colorName] || BACKGROUND_COLOR[DEFAULT_BG_COLOR_NAME]
  return {
    ...page,
    id: page.uuid,
    isJournal: page['journal?'] ?? page.isJournal,
    isFavorite: favoritePages.includes(page.originalName?.toLocaleLowerCase()),
    bgColor,
  }
}
