/* eslint-disable no-useless-escape */
import type { BlockEntity } from '@logseq/libs/dist/LSPlugin'
import dayjs, { type Dayjs } from 'dayjs'
import { RRule as RRuleClass } from 'rrule'

import type { KanBanItem } from '@/Agenda3/components/kanban/KanBan'
import type { Filter, Settings } from '@/Agenda3/models/settings'
import { AGENDA_DRAWER_REGEX, DATE_FORMATTER, DEFAULT_ESTIMATED_TIME, getRecentDaysRange } from '@/constants/agenda'
import type { AgendaEntity, AgendaEntityDeadline, AgendaEntityPage } from '@/types/entity'
import type { RRule } from '@/types/fullcalendar'
import type { AgendaTaskWithStart, AgendaTaskWithStartOrDeadline } from '@/types/task'
import { fillBlockReference } from '@/util/schedule'
import { genDays } from '@/util/util'

import { parseAgendaDrawer, parseDurationString, parseObjectiveText } from './block'
import {
  type DbTaskInfo,
  getDbAgendaBlocks,
  isAllDayTimestamp,
  isDbGraph,
  statusHistoryToDoneHistory,
  statusHistoryToTimeLogs,
} from './dbGraph'
import { getFavoritePageNames, transformPageToProject } from './project'

export const FREQ_ENUM_MAP = {
  hourly: RRuleClass.HOURLY,
  daily: RRuleClass.DAILY,
  weekly: RRuleClass.WEEKLY,
  monthly: RRuleClass.MONTHLY,
  yearly: RRuleClass.YEARLY,
} as const
const FREQ_MAP = {
  h: 'hourly',
  d: 'daily',
  w: 'weekly',
  m: 'monthly',
  y: 'yearly',
} as const

export type BlockFromQuery = BlockEntity & {
  marker: 'TODO' | 'DOING' | 'NOW' | 'LATER' | 'WAITING' | 'DONE' | 'CANCELED'
  deadline?: number
  page: AgendaEntityPage
  repeated?: boolean
  /** only present for blocks from a DB graph */
  db?: DbTaskInfo
}
export type BlockFromQueryWithFilters = BlockFromQuery & {
  filters?: Filter[]
}
export const getAgendaEntities = async (settings: Settings) => {
  const favoritePages = await getFavoritePageNames()
  let blocks = (await isDbGraph()) ? await getDbAgendaBlocks() : await getFileAgendaBlocks()
  if (!blocks || blocks?.length === 0) return []

  const filters = settings.filters?.filter((_filter) => settings.selectedFilters?.includes(_filter.id)) ?? []

  if (settings.selectedFilters?.length) {
    const filterBlocks = await retrieveFilteredBlocks(filters)
    const filterBlockIds = filterBlocks.map((block) => block.uuid)
    blocks = blocks
      .filter((block) => filterBlockIds.includes(block.uuid))
      .map((block) => {
        return {
          ...block,
          filters: filterBlocks
            .filter((filterBlock) => filterBlock.uuid === block.uuid)
            .map((filterBlock) => filterBlock.filter),
        }
      })
  }
  const promiseList: Promise<AgendaEntity[]>[] = blocks.map(async (block) => {
    const task = await transformBlockToAgendaEntity(block, settings, favoritePages)
    const recurringPastTasks: AgendaEntity[] =
      task.doneHistory?.map((pastTaskEnd) => {
        const { estimatedTime = DEFAULT_ESTIMATED_TIME } = task
        const spanTime = task.status === 'done' && task.actualTime ? task.actualTime : estimatedTime
        return {
          ...task,
          id: task.id + '_' + pastTaskEnd.format('YYYYMMDDHHmm'),
          start: pastTaskEnd.subtract(spanTime, 'minute'),
          recurringPast: true,
          rrule: undefined,
          repeated: false,
          status: 'done',
          actualTime: task.estimatedTime,
        }
      }) ?? []
    return [task].concat(recurringPastTasks)
  })

  const tasks = await Promise.all(promiseList)
  return tasks.flat()
}

/**
 * retrieve task blocks from a file graph
 */
const getFileAgendaBlocks = async (): Promise<BlockFromQueryWithFilters[]> => {
  const blocks = (await logseq.DB.datascriptQuery(`
  [:find (pull
    ?block
    [:block/uuid
      :block/parent
      :db/id
      :block/left
      :block/collapsed?
      :block/format
      :block/_refs
      :block/path-refs
      :block/tags
      :block/content
      :block/marker
      :block/priority
      :block/properties
      :block/properties-order
      :block/properties-text-values
      :block/pre-block?
      :block/scheduled
      :block/deadline
      :block/repeated?
      :block/created-at
      :block/updated-at
      :block/file
      :block/heading-level
      {:block/page
        [:db/id :block/uuid :block/name :block/original-name :block/journal-day :block/journal? :block/properties]}
      {:block/refs
        [:db/id :block/uuid :block/name :block/original-name :block/journal-day :block/journal? :block/properties]}])
    :where
    [?block :block/marker ?marker]
    [(contains? #{"TODO" "DOING" "NOW" "LATER" "WAITING" "DONE"} ?marker)]]
  `)) as BlockFromQueryWithFilters[]
  if (!blocks || blocks?.length === 0) return []

  return blocks.flat().map((block) => ({
    ...block,
    uuid: typeof block.uuid === 'string' ? block.uuid : block.uuid?.['$uuid$'],
    repeated: block['repeated?'],
    page: {
      ...block.page,
      uuid: block.page?.['uuid'],
      originalName: block.page?.['original-name'],
      journalDay: block.page?.['journal-day'],
      isJournal: block.page?.['journal?'],
      properties: block.page?.['properties'],
    },
    refs: block.refs?.map((_page) => ({
      ..._page,
      uuid: _page?.['uuid'],
      journalDay: _page?.['journal-day'],
      originalName: _page?.['original-name'],
      isJournal: _page?.['journal?'],
      properties: _page?.['properties'],
    })),
  })) as unknown as BlockFromQueryWithFilters[]
}

type ParsedTaskFields = Pick<
  AgendaEntity,
  | 'title'
  | 'start'
  | 'allDay'
  | 'deadline'
  | 'status'
  | 'estimatedTime'
  | 'end'
  | 'objective'
  | 'bindObjectiveId'
  | 'timeLogs'
  | 'doneHistory'
  | 'rrule'
>

/**
 * transform logseq block to agenda task
 */
export const transformBlockToAgendaEntity = async (
  block: BlockFromQueryWithFilters,
  settings: Settings,
  favoritePages?: string[],
): Promise<AgendaEntity> => {
  const _favoritePages = favoritePages ?? (await getFavoritePageNames())
  const { general = {} } = settings
  const { uuid, page, filters, format } = block

  const fields = block.db ? parseDbTaskFields(block, block.db) : parseFileTaskFields(block)
  const { title } = fields
  const showTitle = await formatTaskTitle(title, format)

  let { start } = fields
  if (!start && page.isJournal && general?.useJournalDayAsSchedule) {
    start = dayjs(String(page.journalDay), 'YYYYMMDD')
  }

  // actual time
  const timeLogs = fields.timeLogs ?? []
  const actualTime = timeLogs.length > 0 ? timeLogs.reduce((acc, timeLog) => acc + timeLog.amount, 0) : undefined

  // filters
  let _filters: Filter[] = filters ?? []
  if (settings.selectedFilters?.length && !filters?.length) {
    const settingsFilters = settings.filters?.filter((_filter) => settings.selectedFilters?.includes(_filter.id)) ?? []
    const filterBlocks = await retrieveFilteredBlocks(settingsFilters)
    const belongFilters = filterBlocks
      .filter((filterBlock) => filterBlock.uuid === block.uuid)
      .map((filterBlock) => filterBlock.filter)
    _filters = belongFilters
  }

  return {
    ...fields,
    id: uuid,
    showTitle,
    start,
    actualTime,
    project: transformPageToProject(page, _favoritePages),
    filters: _filters,
    timeLogs,
    // TODO: read from logseq
    // label: page,
    // repeat: ''
    subtasks: [],
    notes: [],
    rawBlock: block,
  }
}

/**
 * parse task fields from a file graph block (markdown / org text)
 */
const parseFileTaskFields = (block: BlockFromQuery): ParsedTaskFields => {
  const { marker, content, scheduled: scheduledNumber, deadline: deadlineNumber } = block

  const title = content.split('\n')[0]?.replace(marker, '')?.trim()

  let allDay = true
  // parse SCHEDULED
  let start: Dayjs | undefined
  if (scheduledNumber) {
    const dateString = block.content
      ?.split('\n')
      ?.find((l) => l.startsWith(`SCHEDULED:`))
      ?.trim()
    const time = / (\d{2}:\d{2})[ >]/.exec(dateString!)?.[1] || null
    if (time) allDay = false
    start = time ? dayjs(`${scheduledNumber} ${time}`, 'YYYYMMDD HH:mm') : dayjs('' + scheduledNumber, 'YYYYMMDD')
  }

  // parse DEADLINE
  let deadline: AgendaEntityDeadline | undefined
  if (deadlineNumber) {
    const dateString = block.content
      ?.split('\n')
      ?.find((l) => l.startsWith(`DEADLINE:`))
      ?.trim()
    const time = / (\d{2}:\d{2})[ >]/.exec(dateString!)?.[1] || null
    deadline = {
      value: time ? dayjs(`${deadlineNumber} ${time}`, 'YYYYMMDD HH:mm') : dayjs('' + deadlineNumber, 'YYYYMMDD'),
      allDay: !time,
    }
  }

  // status
  const status = marker === 'DONE' ? 'done' : 'todo'

  const agendaDrawer = parseAgendaDrawer(block.content)

  /**
   * parse logbook
   * "TODO Agenda new task design\n:LOGBOOK:\nCLOCK: [2023-09-16 Sat 15:35:51]--[2023-09-16 Sat 16:37:57]"
   * => [{ start: Dayjs, end: Dayjs, amount: 120 }]
   */
  const timeLogs = content
    .split('\n')
    .filter((l) => l.startsWith('CLOCK: ['))
    .map((item) => {
      // item: CLOCK: [2023-09-16 Sat 15:35:51]--[2023-09-16 Sat 16:37:57] -> [2023-09-1615:35:51, 2023-09-1616:37:57]
      const [startText, endText] = item.replace(/[a-zA-Z\s\[\]]/g, '').split('--')
      if (!startText || !endText) return null
      const start = dayjs(startText, 'YYYY-MM-DDHH:mm:ss')
      const end = dayjs(endText, 'YYYY-MM-DDHH:mm:ss')
      return { start, end, amount: end.diff(start, 'minute') }
    })
    .filter(Boolean)

  /**
   * parse done history
   * "TODO Agenda new task design\n:LOGBOOK:\n* State "DONE" from "TODO" [2023-10-09 Mon 08:16]\n:END:"
   * => Dayjs[]
   */
  const doneHistory = content
    .split('\n')
    .filter((l) => l.startsWith('* State "DONE" from '))
    .map((item) => {
      const datetimeString = item.replace(/[a-zA-Z\s\[\]*"]/g, '')
      return dayjs(datetimeString, 'YYYY-MM-DDHH:mm')
    })

  // recurring info from scheduled
  let rrule: RRule | undefined
  if (block.repeated && scheduledNumber) {
    const scheduledString =
      block.content
        ?.split('\n')
        ?.find((l) => l.startsWith(`SCHEDULED:`))
        ?.trim() ?? ''
    const _rrule = parseRRule(scheduledString)
    if (_rrule) rrule = _rrule
  }

  return {
    title,
    start,
    allDay,
    deadline,
    status,
    estimatedTime: agendaDrawer && agendaDrawer.estimated ? agendaDrawer.estimated : undefined,
    end: agendaDrawer?.end,
    objective: agendaDrawer?.objective,
    bindObjectiveId: agendaDrawer?.bindObjectiveId,
    timeLogs,
    doneHistory,
    rrule,
  }
}

const DB_RECUR_UNIT_TO_FREQ = {
  hour: 'hourly',
  day: 'daily',
  week: 'weekly',
  month: 'monthly',
  year: 'yearly',
} as const
/**
 * parse task fields from a DB graph block (typed properties)
 */
export const parseDbTaskFields = (block: BlockFromQuery, info: DbTaskInfo): ParsedTaskFields => {
  // graphs migrated from files keep the `:AGENDA:` drawer as text in the title, properties take precedence
  const legacyDrawer = parseAgendaDrawer(block.content)
  const start = info.scheduled ? dayjs(info.scheduled) : undefined
  const allDay = start ? isAllDayTimestamp(start) : true

  let deadline: AgendaEntityDeadline | undefined
  if (info.deadline) {
    const value = dayjs(info.deadline)
    deadline = { value, allDay: isAllDayTimestamp(value) }
  }

  // repeating tasks are recorded in the status history each time they are done
  const freq = info.repeat ? DB_RECUR_UNIT_TO_FREQ[info.repeat.unit] : undefined
  let rrule: RRule | undefined
  if (start && info.repeat && freq) {
    rrule = {
      freq,
      interval: info.repeat.frequency,
      dtstart: allDay ? start.format(DATE_FORMATTER) : start.format(),
    }
  }

  return {
    title: block.content.replace(AGENDA_DRAWER_REGEX, '').split('\n')[0].trim(),
    start,
    allDay,
    deadline,
    status: info.status === 'done' ? 'done' : 'todo',
    estimatedTime: info.estimated
      ? parseDurationString(info.estimated) || undefined
      : legacyDrawer?.estimated || undefined,
    end: info.end ? dayjs(info.end, DATE_FORMATTER) : legacyDrawer?.end,
    objective: info.objective ? parseObjectiveText(info.objective) : legacyDrawer?.objective,
    bindObjectiveId: info.bindObjectiveId ?? legacyDrawer?.bindObjectiveId,
    timeLogs: statusHistoryToTimeLogs(info.statusHistory),
    doneHistory: info.repeat ? statusHistoryToDoneHistory(info.statusHistory) : [],
    rrule,
  }
}

/**
 * parse recurring rules
 * SCHEDULED: <2023-10-10 Tue ++1d> -> { freq: 'daily', interval: 1, dtstart: '2023-10-10' }
 * SCHEDULED: <2023-10-10 Tue .+1d> -> { freq: 'daily', interval: 1, dtstart: '2023-10-10' }
 * SCHEDULED: <2023-10-10 Tue +1d> ->  { freq: 'daily', interval: 1, dtstart: '2023-10-10' }
 * SCHEDULED: <2023-10-10 Tue 10:00 +1d> ->  { freq: 'daily', interval: 1, dtstart: '2023-10-10T10:00:00' }
 */
function parseRRule(input: string): RRule | null {
  const cleanedInput = input.replace('SCHEDULED:', '').replace('<', '').replace('>', '').trim()
  const parts = cleanedInput.split(' ')

  function parseFreq(freq: string) {
    const rruleReg = /[.+]*\+(\d+)([hdwmy])/
    const res = freq.match(rruleReg)
    if (!res) return null
    return {
      freq: FREQ_MAP[res[2]],
      interval: Number(res[1]),
    }
  }

  if (parts.length === 4) {
    const start = dayjs(parts[0] + ' ' + parts[2], 'YYYY-MM-DD HH:mm')
    const res = parseFreq(parts[3])
    if (!res) return null
    return {
      freq: res.freq,
      interval: res.interval,
      dtstart: start.format(),
    }
  } else if (parts.length === 3) {
    const res = parseFreq(parts[2])
    if (!res) return null
    return {
      freq: res.freq,
      interval: res.interval,
      dtstart: parts[0],
    }
  }
  return null
}

export const DATE_FORMATTER_FOR_KEY = 'YYYYMMDD'
/**
 * separate tasks day by day
 */
export const separateTasksInDay = (
  tasks: AgendaTaskWithStartOrDeadline[],
): Map<string, AgendaTaskWithStartOrDeadline[]> => {
  // separate tasks in day based on scheduled date
  const tasksMap = new Map<string, AgendaTaskWithStartOrDeadline[]>()
  tasks.forEach((task) => {
    if (!task.start && !task.deadline?.value) return
    const taskDayStr = task.start
      ? task.start.format(DATE_FORMATTER_FOR_KEY)
      : task.deadline!.value.format(DATE_FORMATTER_FOR_KEY)
    if (tasksMap.has(taskDayStr)) {
      tasksMap.get(taskDayStr)?.push(task)
    } else {
      tasksMap.set(taskDayStr, [task])
    }
  })
  const arr = Array.from(tasksMap)
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([day, tasks]) => [day, tasks] as const)
  return new Map(arr)
}

/**
 * adapt task to kanban
 */
export const transformTasksToKanbanTasks = (
  tasks: AgendaTaskWithStartOrDeadline[],
  options: { showFirstEventInCycleOnly?: boolean } = {},
): KanBanItem[] => {
  const { showFirstEventInCycleOnly = false } = options
  const today = dayjs()
  return tasks
    .map((task) => {
      const { allDay, end, start } = task

      // splitting multi-days task into single-day tasks
      if (allDay && end && start) {
        const days = genDays(start, end)
        return days.map((day) => {
          const isPast = day.isBefore(today, 'day')
          const isEndDay = day.isSame(end, 'day')
          return {
            ...task,
            start: day,
            // filtered: true,
            // 过去且不是结束日期的任务默认为已完成
            status: (isPast && !isEndDay) || task.status === 'done' ? 'done' : 'todo',
          } as KanBanItem
        })
      }

      // show recurring task
      if (task.rrule) {
        const rruleInstance = getRRuleInstance(showFirstEventInCycleOnly ? { ...task.rrule, count: 1 } : task.rrule)
        const [startDay, endDay] = getRecentDaysRange()
        const dates = rruleInstance.between(startDay.toDate(), endDay.add(1, 'day').toDate())
        return dates.map((date) => {
          return {
            ...task,
            start: dayjs(date),
          }
        })
      }

      return task
      // return {
      //   ...task,
      //   filtered: task.recurringPast || Boolean(task.rrule),
      // }
    })
    .flat()
}

export function getRRuleInstance(rrule: RRule) {
  return new RRuleClass({
    ...rrule,
    freq: FREQ_ENUM_MAP[rrule.freq],
    dtstart: dayjs(rrule.dtstart).toDate(),
  })
}

/**
 * categorize task according to project name
 */
export const categorizeTasksByPage = (tasks: AgendaEntity[]) => {
  const categorizedTasks: Record<string, AgendaEntity[]> = {}
  tasks.forEach((task) => {
    const { originalName: projectName } = task.project
    if (!categorizedTasks[projectName]) {
      categorizedTasks[projectName] = []
    }
    categorizedTasks[projectName].push(task)
  })
  return Object.values(categorizedTasks).map((projectTasks) => {
    return {
      project: projectTasks[0].project,
      tasks: projectTasks,
    }
  })
}

function replaceLinks(text: string, format: 'org' | 'markdown' = 'markdown') {
  if (format === 'org') {
    const orgRegex = /\[\[([^\]]+)\]\[([^\]]+)\]\]/g
    return text.replace(orgRegex, (match, link, title) => title)
  }
  const markdownRegex = /\[([^\]]+)\]\(([^)]+)\)/g
  return text.replace(markdownRegex, (match, title, link) => title)
}
/**
 * replace page reference
 * [[test]] -> test
 */
function replacePageReference(text: string) {
  const pageReferenceRegex = /\[\[([^\]]+)\]\]/g
  return text.replace(pageReferenceRegex, (match, title) => title)
}

/**
 * replace block reference
 * ((some-id-id)) -> block reference
 */
async function replaceBlockReference(text: string): Promise<string> {
  const blockIds = Array.from(text.matchAll(/\(\(([\w-]+)\)\)/g)).map((match) => match[1])
  const blocks = await Promise.all(
    blockIds.map((uuid) => {
      // if not a valid uuid, return null
      if (!uuid.match(/^[\w-]{31,}$/)) return null
      return logseq.Editor.getBlock(uuid)
    }),
  )
  blocks.forEach((block, index) => {
    if (block?.content) {
      const firstLine = block.content.split('\n')[0]
      text = text.replace(`((${blockIds[index]}))`, firstLine)
    }
  })
  return text
}

/**
 * format title
 * 1. link [title](link) or [[link][title]] -> title
 * 2. page reference [[test]] -> test
 * 3. block reference ((sdfash-sdfa-ss)) -> test
 */
export const formatTaskTitle = async (title: string, format: BlockEntity['format']) => {
  return replaceLinks(replacePageReference(await replaceBlockReference(title)), format)

  // return await fillBlockReference(task.title)
}

export const execQuery = async (query: string): Promise<BlockEntity[] | null> => {
  if (query.startsWith('(')) {
    return logseq.DB.q(query)
  }
  return logseq.DB.datascriptQuery(query)
}

type BlockEntityWithFilter = BlockEntity & {
  filter: Filter
}
export const retrieveFilteredBlocks = async (filters: Filter[]): Promise<BlockEntityWithFilter[]> => {
  const list = filters.map(async (filter) => {
    const blocks = await execQuery(filter.query)
    return blocks?.flat(Infinity)?.map((block) => ({
      ...block,
      filter,
    }))
  })
  const result = await Promise.all(list)
  return result.flat(Infinity).filter(Boolean) as BlockEntityWithFilter[]
}
