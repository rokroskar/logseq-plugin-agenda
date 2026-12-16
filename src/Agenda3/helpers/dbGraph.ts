/**
 * Support for Logseq DB graphs.
 *
 * In a DB graph a task is not markdown text: the title lives in `:block/title`, while status, scheduled,
 * deadline and repeat rules are typed properties. Agenda specific data (estimated time, end date, objective)
 * is stored in plugin owned `:string` properties instead of the `:AGENDA:` drawer, and time logs are derived
 * from Logseq's status history instead of the `:LOGBOOK:` drawer.
 */
import type { BlockEntity, PageEntity } from '@logseq/libs/dist/LSPlugin'
import dayjs, { type Dayjs } from 'dayjs'

import type { TimeLog } from '@/types/task'

import type { BlockFromQuery } from './task'

/** DB graph APIs that are missing from the bundled @logseq/libs typings */
type DbEditorApi = {
  upsertProperty: (
    key: string,
    schema?: Partial<{ type: string; cardinality: 'one' | 'many'; hide: boolean; public: boolean }>,
  ) => Promise<unknown>
  getProperty: (key: string) => Promise<{ ident?: string } | null>
  upsertBlockProperty: (block: string, key: string, value: unknown) => Promise<void>
  removeBlockProperty: (block: string, key: string) => Promise<void>
  addBlockTag: (block: string, tag: string) => Promise<void>
  appendBlockInPage: (page: string, content: string) => Promise<BlockEntity | null>
  getTodayPage: () => Promise<PageEntity | null>
  createJournalPage: (date: string | Date) => Promise<PageEntity | null>
}
const dbEditor = () => logseq.Editor as unknown as DbEditorApi

export type DbTaskStatus = 'backlog' | 'todo' | 'doing' | 'in-review' | 'done' | 'canceled'
export type DbRecurUnit = 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year'
export type DbTaskInfo = {
  status: DbTaskStatus
  /** epoch ms */
  scheduled?: number
  /** epoch ms */
  deadline?: number
  repeat?: { frequency: number; unit: DbRecurUnit }
  estimated?: string
  end?: string
  objective?: string
  bindObjectiveId?: string
  /** status changes ordered by time, from Logseq's property history */
  statusHistory: { status: DbTaskStatus; time: number }[]
}

export const TASK_TAG = 'logseq.class/Task'
export const DB_PROPERTY = {
  status: 'logseq.property/status',
  scheduled: 'logseq.property/scheduled',
  deadline: 'logseq.property/deadline',
} as const
/** plugin owned properties, replacing the `:AGENDA:` drawer of file graphs */
export const AGENDA_PROPERTY = {
  estimated: 'agenda-estimated',
  end: 'agenda-end',
  objective: 'agenda-objective',
  bindObjectiveId: 'agenda-bind-objective-id',
} as const
type AgendaPropertyKey = keyof typeof AGENDA_PROPERTY

// ========== graph type ==========
let isDbGraphPromise: Promise<boolean> | null = null
let statusIdsPromise: Promise<Partial<Record<DbTaskStatus, number>>> | null = null
const agendaPropertyIdents = new Map<AgendaPropertyKey, string>()

export const isDbGraph = (): Promise<boolean> => {
  if (!isDbGraphPromise) {
    const app = logseq.App as unknown as { checkCurrentIsDbGraph?: () => Promise<unknown> }
    // older Logseq versions don't have this API, and the web proxy returns `{ error }` instead of throwing
    isDbGraphPromise = Promise.resolve(app.checkCurrentIsDbGraph?.())
      .then((res) => res === true)
      .catch(() => false)
  }
  return isDbGraphPromise
}

/** must be called when the current graph changes */
export const resetDbGraphCache = () => {
  isDbGraphPromise = null
  statusIdsPromise = null
  agendaPropertyIdents.clear()
}

// ========== pure helpers ==========
/** ":logseq.property/status.done" -> "logseq.property/status.done" */
export const normalizeIdent = (value: unknown) => String(value ?? '').replace(/^:/, '')

export const statusFromIdent = (ident: unknown): DbTaskStatus =>
  (normalizeIdent(ident).split('/status.')[1] as DbTaskStatus) || 'todo'

export const recurUnitFromIdent = (ident: unknown): DbRecurUnit =>
  (normalizeIdent(ident).split('/recur-unit.')[1] as DbRecurUnit) || 'day'

/** a DB datetime without time is stored as local midnight */
export const isAllDayTimestamp = (date: Dayjs) => date.hour() === 0 && date.minute() === 0

/** the value written to a DB datetime property */
export const toDbDatetime = (date: Dayjs, allDay: boolean) => (allDay ? date.startOf('day') : date).valueOf()

/** map a DB status to the marker Agenda uses for file graphs */
export const statusToMarker = (status: DbTaskStatus): BlockFromQuery['marker'] => {
  if (status === 'done') return 'DONE'
  if (status === 'doing') return 'DOING'
  if (status === 'canceled') return 'CANCELED'
  return 'TODO'
}

/**
 * DB graphs store references in titles as `[[uuid]]`
 * "read [[6710...]]" -> "read [[Some page]]"
 */
export const resolveTitleReferences = (title: string, refs: { uuid?: string; title?: string }[] = []) => {
  return title.replace(/\[\[([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]\]/g, (match, uuid) => {
    const ref = refs.find((r) => r.uuid === uuid)
    return ref?.title ? `[[${ref.title}]]` : match
  })
}

/**
 * Time spent in "Doing" counts as a time log, like CLOCK entries in file graphs.
 * A log that is still running is not included.
 */
export const statusHistoryToTimeLogs = (history: DbTaskInfo['statusHistory']): TimeLog[] => {
  const sorted = [...history].sort((a, b) => a.time - b.time)
  return sorted
    .map((entry, index) => {
      const next = sorted[index + 1]
      if (entry.status !== 'doing' || !next) return null
      const start = dayjs(entry.time)
      const end = dayjs(next.time)
      return { start, end, amount: end.diff(start, 'minute') }
    })
    .filter(Boolean)
}

export const statusHistoryToDoneHistory = (history: DbTaskInfo['statusHistory']): Dayjs[] =>
  history
    .filter((entry) => entry.status === 'done')
    .sort((a, b) => a.time - b.time)
    .map((entry) => dayjs(entry.time))

type PulledPage = { id: number; uuid: string; name?: string; title?: string; 'journal-day'?: number }
type PulledBlock = {
  id: number
  uuid: string
  title?: string
  page?: PulledPage
  refs?: PulledPage[]
}

/** shape a DB block like the file graph query result, so the rest of Agenda can stay the same */
export const toBlockFromQuery = (
  block: PulledBlock,
  info: DbTaskInfo,
  pageProperties: Record<string, string> = {},
): BlockFromQuery => {
  const title = resolveTitleReferences(block.title ?? '', block.refs)
  const page = block.page
  return {
    id: block.id,
    uuid: block.uuid,
    content: title,
    format: 'markdown',
    marker: statusToMarker(info.status),
    repeated: Boolean(info.repeat),
    properties: {},
    page: {
      ...page,
      uuid: page?.uuid ?? '',
      originalName: page?.title ?? page?.name ?? '',
      journalDay: page?.['journal-day'],
      isJournal: Boolean(page?.['journal-day']),
      properties: pageProperties,
    },
    refs: block.refs?.map((ref) => ({
      ...ref,
      originalName: ref.title,
      journalDay: ref['journal-day'],
      isJournal: Boolean(ref['journal-day']),
    })),
    db: info,
  } as unknown as BlockFromQuery
}

// ========== queries ==========
const query = async <T>(q: string): Promise<T[]> => {
  const res = await logseq.DB.datascriptQuery(q)
  return Array.isArray(res) ? (res as T[]) : []
}

const PAGE_PULL = '[:db/id :block/uuid :block/name :block/title :block/journal-day]'
const BLOCK_PULL = `[:db/id :block/uuid :block/title {:block/page ${PAGE_PULL}} {:block/refs ${PAGE_PULL}}]`

/** every block with a status, except canceled ones; optionally limited to a single block */
const taskWhere = (eid?: number) => `
  ${eid ? `[(ground ${eid}) ?b]` : ''}
  [?b :logseq.property/status ?s]
  [?b :block/page]
  [?s :db/ident ?status]
  [(not= ?status :logseq.property/status.canceled)]`

const getAgendaPropertyIdent = async (key: AgendaPropertyKey): Promise<string | undefined> => {
  const cached = agendaPropertyIdents.get(key)
  if (cached) return cached
  const property = await dbEditor()
    .getProperty(AGENDA_PROPERTY[key])
    .catch(() => null)
  const ident = property?.ident ? normalizeIdent(property.ident) : undefined
  if (ident) agendaPropertyIdents.set(key, ident)
  return ident
}

const toMap = <V>(rows: [number, V][]) => new Map(rows.map(([eid, value]) => [eid, value]))

/**
 * retrieve agenda tasks from a DB graph
 */
export const getDbAgendaBlocks = async (eid?: number): Promise<BlockFromQuery[]> => {
  const where = taskWhere(eid)
  const pluginKeys = Object.keys(AGENDA_PROPERTY) as AgendaPropertyKey[]
  const pluginIdents = await Promise.all(pluginKeys.map(getAgendaPropertyIdent))

  const [blocks, scheduled, deadline, repeated, recurFrequency, recurUnit, history, pageColors, ...pluginValues] =
    await Promise.all([
      query<[PulledBlock, string]>(`[:find (pull ?b ${BLOCK_PULL}) ?status :where ${where}]`),
      query<[number, number]>(`[:find ?b ?v :where ${where} [?b :logseq.property/scheduled ?v]]`),
      query<[number, number]>(`[:find ?b ?v :where ${where} [?b :logseq.property/deadline ?v]]`),
      query<[number]>(`[:find ?b :where ${where} [?b :logseq.property.repeat/repeated? true]]`),
      query<[number, number]>(
        `[:find ?b ?v :where ${where} [?b :logseq.property.repeat/recur-frequency ?f] [?f :logseq.property/value ?v]]`,
      ),
      query<[number, string]>(
        `[:find ?b ?v :where ${where} [?b :logseq.property.repeat/recur-unit ?u] [?u :db/ident ?v]]`,
      ),
      query<[number, string, number]>(`[:find ?b ?v ?t :where ${where}
        [?h :logseq.property.history/block ?b]
        [?h :logseq.property.history/property ?p]
        [?p :db/ident :logseq.property/status]
        [?h :logseq.property.history/ref-value ?hv]
        [?hv :db/ident ?v]
        [?h :block/created-at ?t]]`),
      getDbPageColors(),
      ...pluginIdents.map((ident) =>
        ident ? query<[number, string]>(`[:find ?b ?v :where ${where} [?b :${ident} ?v]]`) : Promise.resolve([]),
      ),
    ])

  const scheduledMap = toMap(scheduled)
  const deadlineMap = toMap(deadline)
  const repeatedSet = new Set(repeated.map(([b]) => b))
  const recurFrequencyMap = toMap(recurFrequency)
  const recurUnitMap = toMap(recurUnit)
  const pluginMaps = pluginValues.map((rows) => toMap(rows as [number, string][]))
  const historyMap = new Map<number, DbTaskInfo['statusHistory']>()
  history.forEach(([b, status, time]) => {
    const list = historyMap.get(b) ?? []
    list.push({ status: statusFromIdent(status), time })
    historyMap.set(b, list)
  })

  return blocks.map(([block, status]) => {
    const id = block.id
    const pluginValue = (key: AgendaPropertyKey) => pluginMaps[pluginKeys.indexOf(key)]?.get(id) || undefined
    const info: DbTaskInfo = {
      status: statusFromIdent(status),
      scheduled: scheduledMap.get(id),
      deadline: deadlineMap.get(id),
      repeat: repeatedSet.has(id)
        ? { frequency: recurFrequencyMap.get(id) ?? 1, unit: recurUnitFromIdent(recurUnitMap.get(id)) }
        : undefined,
      estimated: pluginValue('estimated'),
      end: pluginValue('end'),
      objective: pluginValue('objective'),
      bindObjectiveId: pluginValue('bindObjectiveId'),
      statusHistory: (historyMap.get(id) ?? []).sort((a, b) => a.time - b.time),
    }
    const color = block.page ? pageColors.get(block.page.id) : undefined
    return toBlockFromQuery(block, info, color ? { 'agenda-color': color } : {})
  })
}

/**
 * task blocks whose raw title still contains a legacy `:AGENDA:` drawer, with their current DB info
 */
export const getDbLegacyDrawerBlocks = async () => {
  const [titles, blocks] = await Promise.all([
    query<[string, string]>(`[:find ?uuid ?title
      :where
      [?b :logseq.property/status]
      [?b :block/title ?title]
      [?b :block/uuid ?uuid]]`),
    getDbAgendaBlocks(),
  ])
  const infoMap = new Map(blocks.map((block) => [block.uuid, block.db]))
  return titles
    .filter(([, title]) => title.includes(':AGENDA:'))
    .map(([uuid, title]) => ({ uuid: String(uuid), title, info: infoMap.get(String(uuid)) }))
}

export const getDbAgendaBlock = async (uuid: string): Promise<BlockFromQuery | null> => {
  const block = await logseq.Editor.getBlock(uuid)
  if (!block?.id) return null
  const [result] = await getDbAgendaBlocks(block.id)
  return result ?? null
}

/** `agenda-color` page property, keyed by page entity id */
const getDbPageColors = async (): Promise<Map<number, string>> => {
  const rows = await query<[number, string]>(`[:find ?p ?color
    :where
    [?prop :block/title "agenda-color"]
    [?prop :db/ident ?ident]
    [?p ?ident ?v]
    [?v :block/title ?color]]`).catch(() => [])
  return toMap(rows)
}

/**
 * pages that can be used as projects
 */
export const getDbPages = async () => {
  const [pages, pageColors] = await Promise.all([
    query<[PulledPage]>(`[:find (pull ?p ${PAGE_PULL})
      :where
      [?p :block/name]
      [?p :block/tags ?t]
      [?t :db/ident ?tag]
      [(contains? #{:logseq.class/Page :logseq.class/Journal} ?tag)]]`),
    getDbPageColors(),
  ])
  return pages.map(([page]) => {
    const color = pageColors.get(page.id)
    const properties: Record<string, string> = color ? { 'agenda-color': color } : {}
    return {
      ...page,
      originalName: page.title ?? page.name ?? '',
      journalDay: page['journal-day'],
      isJournal: Boolean(page['journal-day']),
      properties,
    }
  })
}

// ========== writes ==========
const getStatusIds = () => {
  if (!statusIdsPromise) {
    statusIdsPromise = query<[string, number]>(`[:find ?ident ?e
      :where
      [?e :db/ident ?ident]
      [(contains? #{:logseq.property/status.todo :logseq.property/status.doing :logseq.property/status.done} ?ident)]]`)
      .then((rows) => Object.fromEntries(rows.map(([ident, e]) => [statusFromIdent(ident), e])))
      .catch((error) => {
        statusIdsPromise = null
        throw error
      })
  }
  return statusIdsPromise
}

/**
 * Agenda only knows todo / done, so keep richer DB statuses (doing, in-review...) unless done-ness changes
 */
export const isDbStatusChanged = (current: DbTaskStatus | undefined, next: 'todo' | 'done') =>
  !current || (current === 'done') !== (next === 'done')

export const setDbTaskStatus = async (uuid: string, status: 'todo' | 'done') => {
  const statusIds = await getStatusIds()
  const statusId = statusIds[status]
  if (!statusId) throw new Error(`Status "${status}" not found in graph`)
  // closed values are set by their entity id
  return dbEditor().upsertBlockProperty(uuid, DB_PROPERTY.status, statusId)
}

/** set or (with an empty value) remove a property */
const setProperty = async (uuid: string, key: string, value: string | number | undefined | null) => {
  if (value === undefined || value === null || value === '') {
    // removing a property the block doesn't have is not an error for us
    return dbEditor()
      .removeBlockProperty(uuid, key)
      .catch(() => undefined)
  }
  return dbEditor().upsertBlockProperty(uuid, key, value)
}

/** Plugin properties are created as `:string` so the values stay plain text instead of becoming blocks */
const ensureAgendaProperty = async (key: AgendaPropertyKey) => {
  if (await getAgendaPropertyIdent(key)) return
  await dbEditor().upsertProperty(AGENDA_PROPERTY[key], { type: 'string', hide: key === 'bindObjectiveId' })
}

export const setDbAgendaProperty = async (uuid: string, key: AgendaPropertyKey, value: string | undefined) => {
  if (value) await ensureAgendaProperty(key)
  return setProperty(uuid, AGENDA_PROPERTY[key], value)
}

export const setDbDatetime = (uuid: string, key: 'scheduled' | 'deadline', value?: number) =>
  setProperty(uuid, DB_PROPERTY[key], value)

export const updateDbBlockTitle = (uuid: string, title: string) => logseq.Editor.updateBlock(uuid, title)

/**
 * create a block tagged with #Task in the given page
 */
export const createDbTaskBlock = async (pageUuid: string, title: string) => {
  const block = await dbEditor().appendBlockInPage(pageUuid, title)
  if (!block) throw new Error('Failed to create task block')
  await dbEditor().addBlockTag(block.uuid, TASK_TAG)
  await setDbTaskStatus(block.uuid, 'todo')
  return block
}

export const getDbTodayJournalPage = async () => {
  const page = (await dbEditor().getTodayPage()) ?? (await dbEditor().createJournalPage(new Date()))
  if (!page) throw new Error('Failed to create journal page')
  return page
}
