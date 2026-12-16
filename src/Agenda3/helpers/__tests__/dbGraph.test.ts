import dayjs from 'dayjs'
import { describe, expect, test } from 'vitest'

import { DEFAULT_SETTINGS } from '@/Agenda3/models/settings'

import { replaceDbTaskTitle } from '../block'
import {
  type DbTaskInfo,
  isAllDayTimestamp,
  isDbStatusChanged,
  recurUnitFromIdent,
  resolveTitleReferences,
  statusFromIdent,
  statusHistoryToDoneHistory,
  statusHistoryToTimeLogs,
  toBlockFromQuery,
  toDbDatetime,
} from '../dbGraph'
import { transformBlockToAgendaEntity } from '../task'

const PAGE_UUID = '6710a1b2-0000-4000-8000-000000000001'
const REF_UUID = '6710a1b2-0000-4000-8000-000000000002'
const at = (text: string) => dayjs(text).valueOf()

const genInfo = (info: Partial<DbTaskInfo> = {}): DbTaskInfo => ({ status: 'todo', statusHistory: [], ...info })
const DB_BLOCK = {
  id: 200,
  uuid: '6710a1b2-0000-4000-8000-000000000003',
  title: `prepare [[${REF_UUID}]] slides`,
  page: { id: 100, uuid: PAGE_UUID, name: 'oct 19th, 2026', title: 'Oct 19th, 2026', 'journal-day': 20261019 },
  refs: [{ id: 101, uuid: REF_UUID, name: 'sdsc', title: 'SDSC' }],
}

describe('helper: dbGraph', () => {
  test('parse idents', () => {
    expect(statusFromIdent(':logseq.property/status.done')).toBe('done')
    expect(statusFromIdent('logseq.property/status.in-review')).toBe('in-review')
    expect(recurUnitFromIdent(':logseq.property.repeat/recur-unit.week')).toBe('week')
    expect(recurUnitFromIdent(undefined)).toBe('day')
  })

  test('only change status when done-ness changes', () => {
    expect(isDbStatusChanged('doing', 'todo')).toBe(false)
    expect(isDbStatusChanged('in-review', 'todo')).toBe(false)
    expect(isDbStatusChanged('doing', 'done')).toBe(true)
    expect(isDbStatusChanged('done', 'todo')).toBe(true)
    expect(isDbStatusChanged('done', 'done')).toBe(false)
  })

  test('resolve uuid references in title', () => {
    expect(resolveTitleReferences(DB_BLOCK.title, DB_BLOCK.refs)).toBe('prepare [[SDSC]] slides')
    // unknown references are kept
    expect(resolveTitleReferences(`see [[${PAGE_UUID}]]`, [])).toBe(`see [[${PAGE_UUID}]]`)
  })

  test('datetime round trip', () => {
    const day = dayjs('2026-10-19 15:30')
    expect(toDbDatetime(day, true)).toBe(at('2026-10-19 00:00'))
    expect(toDbDatetime(day, false)).toBe(day.valueOf())
    expect(isAllDayTimestamp(dayjs(toDbDatetime(day, true)))).toBe(true)
    expect(isAllDayTimestamp(day)).toBe(false)
  })

  test('status history to time logs and done history', () => {
    const history: DbTaskInfo['statusHistory'] = [
      { status: 'done', time: at('2026-10-19 11:00') },
      { status: 'doing', time: at('2026-10-19 09:00') },
      { status: 'doing', time: at('2026-10-19 13:00') },
    ]
    const timeLogs = statusHistoryToTimeLogs(history)
    // the running log (still doing) is not included
    expect(timeLogs).toHaveLength(1)
    expect(timeLogs[0].amount).toBe(120)
    expect(timeLogs[0].start.format('HH:mm')).toBe('09:00')
    expect(statusHistoryToDoneHistory(history).map((d) => d.format('HH:mm'))).toEqual(['11:00'])
  })

  test('transform DB block to agenda entity', async () => {
    const block = toBlockFromQuery(
      DB_BLOCK,
      genInfo({
        status: 'doing',
        scheduled: at('2026-10-20 10:00'),
        deadline: at('2026-10-24 00:00'),
        estimated: '1h30m',
        end: '2026-10-21',
        bindObjectiveId: 'objective-uuid',
        statusHistory: [
          { status: 'doing', time: at('2026-10-19 09:00') },
          { status: 'todo', time: at('2026-10-19 09:45') },
        ],
      }),
      { 'agenda-color': 'blue' },
    )
    const task = await transformBlockToAgendaEntity(block, DEFAULT_SETTINGS, [])
    expect(task.id).toBe(DB_BLOCK.uuid)
    expect(task.title).toBe('prepare [[SDSC]] slides')
    expect(task.showTitle).toBe('prepare SDSC slides')
    expect(task.status).toBe('todo')
    expect(task.allDay).toBe(false)
    expect(task.start?.format('YYYY-MM-DD HH:mm')).toBe('2026-10-20 10:00')
    expect(task.deadline?.allDay).toBe(true)
    expect(task.deadline?.value.format('YYYY-MM-DD')).toBe('2026-10-24')
    expect(task.estimatedTime).toBe(90)
    expect(task.end?.format('YYYY-MM-DD')).toBe('2026-10-21')
    expect(task.bindObjectiveId).toBe('objective-uuid')
    expect(task.actualTime).toBe(45)
    expect(task.doneHistory).toEqual([])
    expect(task.project.id).toBe(PAGE_UUID)
    expect(task.project.originalName).toBe('Oct 19th, 2026')
    expect(task.project.isJournal).toBe(true)
  })

  test('repeating DB task', async () => {
    const block = toBlockFromQuery(
      DB_BLOCK,
      genInfo({
        scheduled: at('2026-10-20 00:00'),
        repeat: { frequency: 2, unit: 'week' },
        objective: 'week-2026-43',
        statusHistory: [{ status: 'done', time: at('2026-10-06 18:00') }],
      }),
    )
    const task = await transformBlockToAgendaEntity(block, DEFAULT_SETTINGS, [])
    expect(task.allDay).toBe(true)
    expect(task.rrule).toEqual({ freq: 'weekly', interval: 2, dtstart: '2026-10-20' })
    expect(task.doneHistory?.map((d) => d.format('YYYY-MM-DD'))).toEqual(['2026-10-06'])
    expect(task.objective).toEqual({ type: 'week', year: 2026, number: 43 })
  })

  test('journal day as schedule', async () => {
    const block = toBlockFromQuery(DB_BLOCK, genInfo())
    const settings = { ...DEFAULT_SETTINGS, general: { useJournalDayAsSchedule: true } }
    const task = await transformBlockToAgendaEntity(block, settings, [])
    expect(task.start?.format('YYYY-MM-DD')).toBe('2026-10-19')
    expect(task.allDay).toBe(true)
  })

  test('graph migrated from files: legacy :AGENDA: drawer in title', async () => {
    const title = `prepare slides\nsome notes\n:AGENDA:\nestimated: 2h\nend: 2026-10-22\nbindObjectiveId: legacy-objective\n:END:`
    const block = toBlockFromQuery({ ...DB_BLOCK, title }, genInfo({ scheduled: at('2026-10-20 00:00') }))
    const task = await transformBlockToAgendaEntity(block, DEFAULT_SETTINGS, [])
    expect(task.title).toBe('prepare slides')
    expect(task.estimatedTime).toBe(120)
    expect(task.end?.format('YYYY-MM-DD')).toBe('2026-10-22')
    expect(task.bindObjectiveId).toBe('legacy-objective')

    // properties take precedence over the drawer
    const withProperty = toBlockFromQuery({ ...DB_BLOCK, title }, genInfo({ estimated: '45m' }))
    expect((await transformBlockToAgendaEntity(withProperty, DEFAULT_SETTINGS, [])).estimatedTime).toBe(45)
  })

  test('replace DB task title keeps other lines and drops the legacy drawer', () => {
    const title = `old [[${REF_UUID}]]\nsome notes\n:AGENDA:\nestimated: 2h\n:END:`
    expect(replaceDbTaskTitle(title, 'new title')).toBe('new title\nsome notes')
    expect(replaceDbTaskTitle('single line', 'renamed')).toBe('renamed')
  })
})
