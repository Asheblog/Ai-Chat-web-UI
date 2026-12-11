import type { PrismaClient } from '@prisma/client'
import { isMessageAttachmentTableMissing } from '../../utils/chat-images'

export type SystemSettingsMap = Record<string, string>

export type HistoryMessageAttachmentRow = {
  relativePath: string
}

export type HistoryMessageRow = {
  id: number
  role: string
  content: string
  createdAt: Date
  messageGroupId: number | null
  /** 用户消息附带的图片附件（仅相对路径），供多轮上下文回放历史图片。 */
  attachments?: HistoryMessageAttachmentRow[]
}

export type HistoryGroupRow = {
  id: number
  summary: string
  metadataJson?: string | null
}

export type PreStreamHistorySnapshot = {
  messages: HistoryMessageRow[]
  groups: HistoryGroupRow[]
}

export type PreStreamTurnContext = {
  systemSettings: SystemSettingsMap
  history: PreStreamHistorySnapshot
}

export function rowsToSystemSettings(
  rows: Array<{ key: string; value: string | null }>,
): SystemSettingsMap {
  return rows.reduce<SystemSettingsMap>((acc, row) => {
    acc[row.key] = row.value ?? ''
    return acc
  }, {})
}

export async function loadSystemSettingsMap(
  prisma: PrismaClient,
): Promise<SystemSettingsMap> {
  const rows = await prisma.systemSetting.findMany({
    select: { key: true, value: true },
  })
  return rowsToSystemSettings(rows)
}

export async function loadPreStreamHistorySnapshot(
  prisma: PrismaClient,
  params: {
    sessionId: number
    historyUpperBound?: Date | null
  },
): Promise<PreStreamHistorySnapshot> {
  const messageWhere: Record<string, unknown> = {
    sessionId: params.sessionId,
    ...(params.historyUpperBound ? { createdAt: { lte: params.historyUpperBound } } : {}),
  }

  const messageSelect = {
    id: true,
    role: true,
    content: true,
    createdAt: true,
    messageGroupId: true,
  } as const

  // 历史快照要带附件相对路径，后续按预算回放历史图片；未迁移的库没有
  // message_attachments 表，此时退回不带附件的查询，不能让整个会话打不开。
  let messages: HistoryMessageRow[]
  try {
    messages = (await (prisma as any).message.findMany({
      where: messageWhere,
      select: {
        ...messageSelect,
        attachments: {
          select: { relativePath: true },
          orderBy: { id: 'asc' },
        },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })) as HistoryMessageRow[]
  } catch (error) {
    if (!isMessageAttachmentTableMissing(error)) throw error
    messages = (await (prisma as any).message.findMany({
      where: messageWhere,
      select: messageSelect,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })) as HistoryMessageRow[]
  }

  const groupedIds = Array.from(
    new Set(
      messages
        .map((item) => (typeof item.messageGroupId === 'number' ? item.messageGroupId : null))
        .filter((id): id is number => id != null),
    ),
  )

  const groups =
    groupedIds.length > 0
      ? ((await (prisma as any).messageGroup.findMany({
          where: {
            id: { in: groupedIds },
            cancelledAt: null,
          },
          select: {
            id: true,
            summary: true,
            metadataJson: true,
          },
        })) as HistoryGroupRow[])
      : []

  return { messages, groups }
}

export async function loadPreStreamTurnContext(
  prisma: PrismaClient,
  params: {
    sessionId: number
    historyUpperBound?: Date | null
  },
): Promise<PreStreamTurnContext> {
  const [systemSettings, history] = await Promise.all([
    loadSystemSettingsMap(prisma),
    loadPreStreamHistorySnapshot(prisma, params),
  ])
  return { systemSettings, history }
}

export function ungroupedMessagesFromSnapshot(
  history: PreStreamHistorySnapshot,
): Array<{ id: number; role: string; content: string; createdAt: Date }> {
  return history.messages
    .filter((msg) => msg.messageGroupId == null)
    .map((msg) => ({
      id: msg.id,
      role: msg.role,
      content: msg.content,
      createdAt: msg.createdAt,
    }))
}
