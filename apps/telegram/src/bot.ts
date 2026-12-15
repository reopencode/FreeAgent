import { Bot, InlineKeyboard, type Context } from 'grammy'
import { DEFAULT_TARGET, ensureLink, relink, sendWithRecovery } from './chat'
import { isAllowed } from './config'
import { BusyError, NotFoundError, type FreeAgentClient, type ModelChoice, type ProviderInfo, type StreamEvent } from './freeagent'
import { TELEGRAM_LIMIT, splitMessage } from './format'
import type { LinkStore } from './links'

const EDIT_INTERVAL_MS = 1000
const TARGET_PATTERN = /^[\w.:/@+-]{1,200}$/
const TARGET_CALLBACK = 't:'
const DEFAULT_MODEL_CALLBACK = 'td:'
/** Same sentinel as `AUTO_MODEL` in @freeagent/core. Not sent to the provider. */
const AUTO_MODEL = '@auto'
const AUTO_MODEL_CALLBACK = 'ta:'
const MODEL_PAGE_CALLBACK = 'mp:'
const MODEL_PICK_CALLBACK = 'mm:'
const MODEL_BACK_CALLBACK = 'tb'
const MODEL_PAGE_SIZE = 8
const AUTO_TARGET_IDS = new Set(['auto', 'auto-code', 'auto-fast', 'auto-long'])

export const COMMANDS = [
  { command: 'new', description: 'Start a new conversation' },
  { command: 'stop', description: 'Stop the current reply' },
  { command: 'target', description: 'Pick the provider (default: auto)' },
  { command: 'start', description: 'Show help' }
]

const HELP = [
  'FreeAgent bot. Send a message and the reply comes from your free providers.',
  '',
  '/new - start a new conversation',
  '/stop - stop the current reply',
  '/target - pick the provider from the ready list (default: auto). An API provider then asks for a model.',
  '/target <id> - set it directly (auto, auto-code, auto-fast, a provider id, or provider::model)'
].join('\n')

export interface BotDeps {
  token: string
  allowedIds: ReadonlySet<number>
  client: Pick<FreeAgentClient, 'createChat' | 'setTarget' | 'abort' | 'sendMessage' | 'listProviders' | 'listModels'>
  links: LinkStore
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function createBot(deps: BotDeps): Bot {
  const { client, links } = deps
  const bot = new Bot(deps.token)
  const busy = new Set<number>()

  bot.use(async (ctx, next) => {
    if (ctx.chat?.type !== 'private') return
    if (!isAllowed(deps.allowedIds, ctx.from?.id)) {
      await ctx.reply(`This bot is private. To allow your account, add your Telegram user id (${ctx.from?.id}) to TELEGRAM_ALLOWED_IDS.`)
      return
    }
    await next()
  })

  bot.command('start', async (ctx) => {
    try {
      await ensureLink(client, links, ctx.chat.id)
    } catch (err) {
      await ctx.reply(`FreeAgent is not reachable: ${errorText(err)}`)
      return
    }
    await ctx.reply(HELP)
  })

  bot.command('new', async (ctx) => {
    if (busy.has(ctx.chat.id)) {
      await ctx.reply('Still answering. /stop to cancel.')
      return
    }
    try {
      await relink(client, links, ctx.chat.id)
      await ctx.reply('Started a new conversation.')
    } catch (err) {
      await ctx.reply(`Could not start a new conversation: ${errorText(err)}`)
    }
  })

  bot.command('stop', async (ctx) => {
    const link = links.get(ctx.chat.id)
    if (!link) {
      await ctx.reply('Nothing is running.')
      return
    }
    try {
      await ctx.reply((await client.abort(link.chatId)) ? 'Stopping.' : 'Nothing is running.')
    } catch (err) {
      await ctx.reply(`Could not stop: ${errorText(err)}`)
    }
  })

  async function applyTarget(telegramChatId: number, wanted: string): Promise<void> {
    const chatId = await ensureLink(client, links, telegramChatId)
    try {
      await client.setTarget(chatId, wanted)
      links.set(telegramChatId, { chatId, target: wanted })
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err
      links.set(telegramChatId, { chatId, target: wanted })
      await relink(client, links, telegramChatId)
    }
  }

  function clipLabel(label: string): string {
    return label.length <= 40 ? label : `${label.slice(0, 39)}…`
  }

  function alertText(text: string): string {
    return text.length <= 200 ? text : `${text.slice(0, 197)}…`
  }

  /** `prefix<providerId>:<index>`. The provider id is everything before the last colon. */
  function parseIndexed(data: string, prefix: string): { id: string; index: number } | undefined {
    if (!data.startsWith(prefix)) return undefined
    const rest = data.slice(prefix.length)
    const colon = rest.lastIndexOf(':')
    if (colon <= 0) return undefined
    const id = rest.slice(0, colon)
    const index = Number(rest.slice(colon + 1))
    if (!TARGET_PATTERN.test(id) || !Number.isInteger(index) || index < 0 || index > 10_000) return undefined
    return { id, index }
  }

  function modelPage(
    models: ModelChoice[],
    page: number,
    providerId: string,
    providerName: string,
    current: string,
    showAuto: boolean
  ): { text: string; keyboard: InlineKeyboard } {
    const pages = Math.max(1, Math.ceil(models.length / MODEL_PAGE_SIZE))
    const safe = Math.min(Math.max(0, page), pages - 1)
    const start = safe * MODEL_PAGE_SIZE
    const slice = models.slice(start, start + MODEL_PAGE_SIZE)
    const text = `Current target: ${current}\nChoose a model for ${providerName}${pages > 1 ? ` (${safe + 1}/${pages})` : ''}:`
    const keyboard = new InlineKeyboard()
    const autoTarget = `${providerId}::${AUTO_MODEL}`
    if (showAuto && `${AUTO_MODEL_CALLBACK}${providerId}`.length <= 64 && TARGET_PATTERN.test(autoTarget)) {
      keyboard.text(current === autoTarget ? '✓ Auto' : 'Auto', `${AUTO_MODEL_CALLBACK}${providerId}`).row()
    }
    keyboard.text(current === providerId ? '✓ Default model' : 'Default model', `${DEFAULT_MODEL_CALLBACK}${providerId}`).row()
    let placed = 0
    slice.forEach((m, i) => {
      const data = `${MODEL_PICK_CALLBACK}${providerId}:${start + i}`
      if (data.length > 64) return
      const label = current === `${providerId}::${m.id}` ? `✓ ${m.name}` : m.name
      keyboard.text(clipLabel(label), data)
      placed += 1
      if (placed % 2 === 0) keyboard.row()
    })
    if (placed % 2 === 1) keyboard.row()
    if (safe > 0) keyboard.text('Prev', `${MODEL_PAGE_CALLBACK}${providerId}:${safe - 1}`)
    if (safe < pages - 1) keyboard.text('Next', `${MODEL_PAGE_CALLBACK}${providerId}:${safe + 1}`)
    if (safe > 0 || safe < pages - 1) keyboard.row()
    keyboard.text('Back', MODEL_BACK_CALLBACK)
    return { text, keyboard }
  }

  async function providerInfo(id: string): Promise<{ name: string; api: boolean }> {
    try {
      const p = (await client.listProviders()).find((x) => x.id === id)
      return { name: p?.name ?? id, api: !p || p.kind === 'api' }
    } catch {
      return { name: id, api: true }
    }
  }

  /** Shows the model keyboard, or the provider list when this provider no longer has a choice of models. */
  async function editModelPage(ctx: Context, telegramChatId: number, providerId: string, page: number, models?: ModelChoice[]): Promise<void> {
    try {
      const list = models ?? (await client.listModels(providerId))
      if (list.length > 1) {
        const current = links.get(telegramChatId)?.target ?? DEFAULT_TARGET
        const info = await providerInfo(providerId)
        const view = modelPage(list, page, providerId, info.name, current, info.api)
        await ctx.editMessageText(view.text, { reply_markup: view.keyboard }).catch(() => undefined)
        return
      }
    } catch {
      // The model list is gone; fall back to the provider buttons.
    }
    const prompt = await targetPrompt(telegramChatId)
    const text = prompt.error ? `${prompt.text}\nCould not load the provider list: ${prompt.error}` : prompt.text
    await ctx.editMessageText(text, { reply_markup: prompt.keyboard }).catch(() => undefined)
  }

  /** The target prompt: the current target plus buttons for Auto and every enabled, ready provider. */
  async function targetPrompt(telegramChatId: number): Promise<{ text: string; keyboard?: InlineKeyboard; error?: string }> {
    const current = links.get(telegramChatId)?.target ?? DEFAULT_TARGET
    const text = `Current target: ${current}`
    let providers: ProviderInfo[]
    try {
      providers = await client.listProviders()
    } catch (err) {
      return { text, error: errorText(err) }
    }
    const mark = (id: string, label: string): string => (current === id || current.split('::')[0] === id ? `✓ ${label}` : label)
    const keyboard = new InlineKeyboard().text(mark(DEFAULT_TARGET, 'Auto'), `${TARGET_CALLBACK}${DEFAULT_TARGET}`).row()
    const ready = providers.filter(
      (p) => p.enabled && p.status.state === 'ready' && p.id !== DEFAULT_TARGET && TARGET_PATTERN.test(p.id) && `${TARGET_CALLBACK}${p.id}`.length <= 64
    )
    ready.forEach((p, i) => {
      keyboard.text(mark(p.id, p.name), `${TARGET_CALLBACK}${p.id}`)
      if (i % 2 === 1) keyboard.row()
    })
    return { text: ready.length ? `${text}\nChoose a provider:` : `${text}\nNo other provider is ready yet.`, keyboard }
  }

  bot.command('target', async (ctx) => {
    const wanted = ctx.match.trim()
    if (!wanted) {
      const prompt = await targetPrompt(ctx.chat.id)
      await ctx.reply(prompt.error ? `${prompt.text}\nCould not load the provider list: ${prompt.error}` : prompt.text, { reply_markup: prompt.keyboard })
      return
    }
    if (!TARGET_PATTERN.test(wanted)) {
      await ctx.reply('That is not a valid target.')
      return
    }
    try {
      await applyTarget(ctx.chat.id, wanted)
      await ctx.reply(`Target set to ${wanted}.`)
    } catch (err) {
      await ctx.reply(`Could not set the target: ${errorText(err)}`)
    }
  })

  bot.callbackQuery(MODEL_BACK_CALLBACK, async (ctx) => {
    const telegramChatId = ctx.chat?.id
    if (telegramChatId === undefined) {
      await ctx.answerCallbackQuery()
      return
    }
    await ctx.answerCallbackQuery()
    const prompt = await targetPrompt(telegramChatId)
    const text = prompt.error ? `${prompt.text}\nCould not load the provider list: ${prompt.error}` : prompt.text
    await ctx.editMessageText(text, { reply_markup: prompt.keyboard }).catch(() => undefined)
  })

  bot.callbackQuery(new RegExp(`^${AUTO_MODEL_CALLBACK}`), async (ctx) => {
    const providerId = ctx.callbackQuery.data.slice(AUTO_MODEL_CALLBACK.length)
    const telegramChatId = ctx.chat?.id
    const wanted = `${providerId}::${AUTO_MODEL}`
    if (telegramChatId === undefined || !TARGET_PATTERN.test(providerId) || !TARGET_PATTERN.test(wanted)) {
      await ctx.answerCallbackQuery({ text: 'That is not a valid target.' })
      return
    }
    try {
      await applyTarget(telegramChatId, wanted)
    } catch (err) {
      await ctx.answerCallbackQuery({ text: alertText(`Could not set the target: ${errorText(err)}`), show_alert: true })
      return
    }
    await ctx.answerCallbackQuery({ text: `Target set to ${wanted}.` })
    await editModelPage(ctx, telegramChatId, providerId, 0)
  })

  bot.callbackQuery(new RegExp(`^${DEFAULT_MODEL_CALLBACK}`), async (ctx) => {
    const wanted = ctx.callbackQuery.data.slice(DEFAULT_MODEL_CALLBACK.length)
    const telegramChatId = ctx.chat?.id
    if (telegramChatId === undefined || !TARGET_PATTERN.test(wanted)) {
      await ctx.answerCallbackQuery({ text: 'That is not a valid target.' })
      return
    }
    try {
      await applyTarget(telegramChatId, wanted)
    } catch (err) {
      await ctx.answerCallbackQuery({ text: alertText(`Could not set the target: ${errorText(err)}`), show_alert: true })
      return
    }
    await ctx.answerCallbackQuery({ text: `Target set to ${wanted}.` })
    await editModelPage(ctx, telegramChatId, wanted, 0)
  })

  bot.callbackQuery(new RegExp(`^${MODEL_PAGE_CALLBACK}`), async (ctx) => {
    const parsed = parseIndexed(ctx.callbackQuery.data, MODEL_PAGE_CALLBACK)
    const telegramChatId = ctx.chat?.id
    if (!parsed || telegramChatId === undefined) {
      await ctx.answerCallbackQuery({ text: 'That is not a valid target.' })
      return
    }
    let models: ModelChoice[]
    try {
      models = await client.listModels(parsed.id)
    } catch (err) {
      await ctx.answerCallbackQuery({ text: alertText(`Could not load models: ${errorText(err)}`), show_alert: true })
      return
    }
    await ctx.answerCallbackQuery()
    await editModelPage(ctx, telegramChatId, parsed.id, parsed.index, models)
  })

  bot.callbackQuery(new RegExp(`^${MODEL_PICK_CALLBACK}`), async (ctx) => {
    const parsed = parseIndexed(ctx.callbackQuery.data, MODEL_PICK_CALLBACK)
    const telegramChatId = ctx.chat?.id
    if (!parsed || telegramChatId === undefined) {
      await ctx.answerCallbackQuery({ text: 'That is not a valid target.' })
      return
    }
    let models: ModelChoice[]
    try {
      models = await client.listModels(parsed.id)
    } catch (err) {
      await ctx.answerCallbackQuery({ text: alertText(`Could not load models: ${errorText(err)}`), show_alert: true })
      return
    }
    const model = models[parsed.index]
    if (!model) {
      await ctx.answerCallbackQuery({ text: 'That model is no longer listed. Pick again.', show_alert: true })
      await editModelPage(ctx, telegramChatId, parsed.id, 0, models)
      return
    }
    const wanted = `${parsed.id}::${model.id}`
    try {
      await applyTarget(telegramChatId, wanted)
    } catch (err) {
      await ctx.answerCallbackQuery({ text: alertText(`Could not set the target: ${errorText(err)}`), show_alert: true })
      return
    }
    await ctx.answerCallbackQuery({ text: `Target set to ${wanted}.` })
    await editModelPage(ctx, telegramChatId, parsed.id, Math.floor(parsed.index / MODEL_PAGE_SIZE), models)
  })

  bot.callbackQuery(new RegExp(`^${TARGET_CALLBACK}`), async (ctx) => {
    const wanted = ctx.callbackQuery.data.slice(TARGET_CALLBACK.length)
    const telegramChatId = ctx.chat?.id
    if (telegramChatId === undefined || !TARGET_PATTERN.test(wanted)) {
      await ctx.answerCallbackQuery({ text: 'That is not a valid target.' })
      return
    }
    if (!AUTO_TARGET_IDS.has(wanted) && !wanted.includes('::')) {
      let info: ProviderInfo | undefined
      try {
        info = (await client.listProviders()).find((p) => p.id === wanted)
      } catch {
        info = undefined
      }
      if (info?.kind === 'api') {
        try {
          const models = await client.listModels(wanted)
          if (models.length > 1 && `${DEFAULT_MODEL_CALLBACK}${wanted}`.length <= 64) {
            await ctx.answerCallbackQuery()
            await editModelPage(ctx, telegramChatId, wanted, 0, models)
            return
          }
        } catch (err) {
          try {
            await applyTarget(telegramChatId, wanted)
          } catch (setErr) {
            await ctx.answerCallbackQuery({ text: alertText(`Could not set the target: ${errorText(setErr)}`), show_alert: true })
            return
          }
          await ctx.answerCallbackQuery({ text: alertText(`Target set to ${wanted}. Could not load models: ${errorText(err)}`), show_alert: true })
          const prompt = await targetPrompt(telegramChatId)
          await ctx.editMessageText(prompt.text, { reply_markup: prompt.keyboard }).catch(() => undefined)
          return
        }
      }
    }
    try {
      await applyTarget(telegramChatId, wanted)
    } catch (err) {
      await ctx.answerCallbackQuery({ text: alertText(`Could not set the target: ${errorText(err)}`), show_alert: true })
      return
    }
    await ctx.answerCallbackQuery({ text: `Target set to ${wanted}.` })
    const prompt = await targetPrompt(telegramChatId)
    await ctx.editMessageText(prompt.text, { reply_markup: prompt.keyboard }).catch(() => undefined)
  })

  bot.on('message:text', async (ctx) => {
    const text = ctx.message.text
    if (text.startsWith('/')) {
      await ctx.reply('Unknown command.\n\n' + HELP)
      return
    }
    const chatId = ctx.chat.id
    if (busy.has(chatId)) {
      await ctx.reply('Still answering. /stop to cancel.')
      return
    }
    busy.add(chatId)
    // Long polling handles updates one at a time, so the reply runs detached to keep /stop responsive.
    void answer(ctx, text).finally(() => busy.delete(chatId))
  })

  bot.on('message', (ctx) => ctx.reply('Text messages only for now.'))

  async function answer(ctx: Context, text: string): Promise<void> {
    const chatId = ctx.chat!.id
    let messageId: number
    try {
      await ctx.api.sendChatAction(chatId, 'typing').catch(() => undefined)
      messageId = (await ctx.reply('Thinking...')).message_id
    } catch {
      return
    }

    let editing: Promise<void> = Promise.resolve()
    let shown = 'Thinking...'
    const show = (t: string): void => {
      const next = t.length > TELEGRAM_LIMIT ? t.slice(0, TELEGRAM_LIMIT) : t
      if (!next || next === shown) return
      shown = next
      editing = editing.then(() => ctx.api.editMessageText(chatId, messageId, next).then(() => undefined, () => undefined))
    }

    const st = { acc: '', streamed: false, lastEdit: 0, errorMessage: null as string | null, finalContent: null as string | null, doneWithMessage: false }

    const onEvent = (ev: StreamEvent): void => {
      if (ev.type === 'route') {
        st.acc = ''
        if (!st.streamed) show(`Asking ${ev.providerId}...`)
      } else if (ev.type === 'text') {
        st.streamed = true
        st.acc = ev.replace ? ev.text : st.acc + ev.text
        const now = Date.now()
        if (now - st.lastEdit >= EDIT_INTERVAL_MS) {
          st.lastEdit = now
          show(st.acc)
        }
      } else if (ev.type === 'error') {
        st.errorMessage = ev.message
      } else if (ev.type === 'done') {
        st.doneWithMessage = !!ev.message
        st.finalContent = ev.message?.content ?? null
      }
    }

    try {
      await sendWithRecovery(client, links, chatId, text, onEvent)
    } catch (err) {
      st.errorMessage = err instanceof BusyError ? 'Still answering. /stop to cancel.' : errorText(err)
      st.finalContent = null
      st.doneWithMessage = false
      st.acc = ''
    }

    let finalText = st.finalContent?.trim() ? st.finalContent : st.acc
    if (st.errorMessage && (!finalText.trim() || !st.doneWithMessage)) {
      finalText = finalText.trim() ? `${finalText}\n\nError: ${st.errorMessage}` : `Error: ${st.errorMessage}`
    }
    if (!finalText.trim()) finalText = '(empty reply)'

    await editing
    const [first, ...rest] = splitMessage(finalText)
    if (first !== shown) await ctx.api.editMessageText(chatId, messageId, first).catch(() => undefined)
    for (const part of rest) await ctx.api.sendMessage(chatId, part).catch(() => undefined)
  }

  bot.catch((err) => console.error('Telegram bot error:', err.error))
  return bot
}
