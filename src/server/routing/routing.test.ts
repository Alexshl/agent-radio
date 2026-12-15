import { describe, expect, it, vi } from 'vitest'
import type { LlmService } from '../learn/llm'
import { addUser, login, setup, userWithKey } from '../test-utils'
import { llmClassifier } from './classifier'
import { parseExplicit } from './explicit'
import { route } from './router'
import type { Candidate } from './types'

const cand = (id: string, label: string, host: string | null = null, extra: Partial<Candidate> = {}): Candidate => ({
  id,
  label,
  host,
  lastAt: new Date().toISOString(),
  excerpts: ['Готово'],
  lastIsQuestion: false,
  ...extra,
})
const A = cand('id-a', 'agparts', 'devbox')
const B = cand('id-b', 'deploy-server', 'pve')
const C = cand('id-c', 'my-radio')
const all = [A, B, C]

describe('explicit addressing', () => {
  it.each([
    ['ответь agparts да, согласен', 'id-a', 'да, согласен'],
    ['Відповідай agparts: так, роби', 'id-a', 'так, роби'],
    ['reply to agparts yes please go ahead', 'id-a', 'yes please go ahead'],
    ['agparts, запускай тесты', 'id-a', 'запускай тесты'],
    ['в сессию про сервер запускай деплой', 'id-b', 'запускай деплой'],
    ['ответь агпартс что всё ок', 'id-a', 'что всё ок'],
    ['відповідай в сесію май радіо ні', 'id-c', 'ні'],
    ['ответь agpartz да', 'id-a', 'да'],
  ])('%s', (text, target, rest) => {
    const r = parseExplicit(text, all)
    expect(r?.target).toBe(target)
    expect(r?.text).toBe(rest)
  })

  it('does not trigger on ordinary speech', () => {
    expect(parseExplicit('да, согласен', all)).toBeNull()
    expect(parseExplicit('ответь да', all)).toBeNull()
    expect(parseExplicit('запускай тесты по agparts', all)).toBeNull()
  })

  it('an ambiguous name is not decided', () => {
    expect(parseExplicit('ответь server да', [cand('1', 'server-a'), cand('2', 'server-b')])).toBeNull()
  })
})

describe('route', () => {
  it('no candidates', async () => {
    const r = await route({ text: 'да', source: { client: 'web', via: 'button' }, candidates: [] })
    expect(r.target).toBeNull()
    expect(r.method).toBe('none')
  })
  it('the only candidate', async () => {
    const r = await route({ text: 'да', source: { client: 'web', via: 'button' }, candidates: [A] })
    expect(r).toMatchObject({ target: 'id-a', method: 'single', intent: 'reply' })
  })
  it('explicit beats the classifier', async () => {
    const classify = vi.fn()
    const r = await route({ text: 'ответь agparts да', source: { client: 'web', via: 'voice' }, candidates: all }, classify)
    expect(r).toMatchObject({ target: 'id-a', method: 'explicit', text: 'да', confidence: 1 })
    expect(classify).not.toHaveBeenCalled()
  })
  it('a classifier failure leaves no target', async () => {
    const r = await route({ text: 'да', source: { client: 'web', via: 'voice' }, candidates: all }, async () => {
      throw new Error('boom')
    })
    expect(r).toMatchObject({ target: null, method: 'none' })
  })
})

function fakeLlm(data: unknown) {
  const chatJson = vi.fn(async (_s: string, _u: string, schema: { parse: (x: unknown) => unknown }) => ({ data: schema.parse(data) }))
  return { chatJson, configured: () => true } as unknown as LlmService & { chatJson: typeof chatJson }
}

describe('llm classifier', () => {
  it('maps a valid answer to a candidate id and puts the candidates into the prompt', async () => {
    const llm = fakeLlm({ target: 'c2', confidence: 0.9, reason: 'asked a question', text: 'да' })
    const r = await llmClassifier(llm)('да', all)
    expect(r).toMatchObject({ target: 'id-b', confidence: 0.9 })
    const user = llm.chatJson.mock.calls[0]?.[1] as string
    expect(user).toContain('[c2] label: deploy-server, host: pve')
  })
  it('rejects an invented id', async () => {
    const r = await llmClassifier(fakeLlm({ target: 'c9', confidence: 0.99, reason: 'x', text: 'да' }))('да', all)
    expect(r.target).toBeNull()
    expect(r.confidence).toBe(0)
    const r2 = await llmClassifier(fakeLlm({ target: 'id-a', confidence: 0.99, reason: 'x', text: 'да' }))('да', all)
    expect(r2.target).toBeNull()
  })
})

// ---- API flow ----

const SID_A = 'sess-a'
const SID_B = 'sess-b'
const stt = (text: string) => ({ available: true, transcribe: vi.fn(async () => text) })

async function say(t: ReturnType<typeof setup>, token: string, session: string, claude: string, text = 'Готово, перевір?') {
  const res = await t.req('/api/say', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    json: { session, text, claude_session: claude },
  })
  expect(res.status).toBe(200)
}
const upload = (t: ReturnType<typeof setup>, cookie: string) => {
  const form = new FormData()
  form.set('audio', new File(['v'], 'r.webm', { type: 'audio/webm' }))
  return t.req('/api/app/replies', { method: 'POST', body: form, cookie })
}
const rowOf = (t: ReturnType<typeof setup>, id: string) =>
  t.db.$client.prepare('select status, claude_session, text, route_method from replies where id = ?').get(id) as {
    status: string
    claude_session: string | null
    text: string | null
    route_method: string | null
  }
const logOf = (t: ReturnType<typeof setup>, id: string) =>
  t.db.$client.prepare('select * from route_log where reply_id = ?').all(id) as {
    target: string | null
    method: string
    corrected_to: string | null
    candidates: string
  }[]

async function ready(text: string, llm?: LlmService) {
  const t = setup({ stt: stt(text), llm })
  const { token } = await userWithKey(t, 'a@x.io')
  const cookie = await login(t, 'a@x.io')
  return { t, token, cookie }
}

describe('POST /api/app/replies', () => {
  it('no sessions: a draft without a target', async () => {
    const { t, cookie } = await ready('привіт')
    const j = (await (await upload(t, cookie)).json()) as { id: string; status: string; target: string | null; alternatives: unknown[] }
    expect(j).toMatchObject({ status: 'draft', target: null, alternatives: [] })
    expect(rowOf(t, j.id).claude_session).toBeNull()
    expect(logOf(t, j.id)).toHaveLength(1)
  })

  it('the only session: delivered at once, journal written', async () => {
    const { t, token, cookie } = await ready('да, согласен')
    await say(t, token, 'agparts', SID_A)
    const j = (await (await upload(t, cookie)).json()) as { id: string; status: string; target: string; method: string }
    expect(j).toMatchObject({ status: 'new', target: 'agparts', method: 'single' })
    expect(rowOf(t, j.id)).toMatchObject({ status: 'new', claude_session: SID_A })
    const log = logOf(t, j.id)
    expect(log[0]).toMatchObject({ target: SID_A, method: 'single' })
    expect(JSON.parse(log[0]?.candidates ?? '[]')).toEqual([{ id: SID_A, label: 'agparts', host: null }])
    // the session's inbox gets it
    const inbox = await t.req(`/api/replies?session=${SID_A}`, { headers: { Authorization: `Bearer ${token}` } })
    expect(JSON.stringify(await inbox.json())).toContain('да, согласен')
  })

  it('explicit name with two sessions: delivered with the name stripped', async () => {
    const { t, token, cookie } = await ready('ответь server да')
    await say(t, token, 'agparts', SID_A)
    await say(t, token, 'deploy-server', SID_B)
    const j = (await (await upload(t, cookie)).json()) as { id: string; status: string; text: string; target: string }
    expect(j).toMatchObject({ status: 'new', target: 'deploy-server', text: 'да' })
    expect(rowOf(t, j.id).claude_session).toBe(SID_B)
  })

  it('low confidence: confirm, then picked another session -> corrected_to', async () => {
    const llm = fakeLlm({ target: 'c1', confidence: 0.5, reason: 'guess', text: 'да' })
    const { t, token, cookie } = await ready('да', llm)
    await say(t, token, 'agparts', SID_A)
    await say(t, token, 'deploy-server', SID_B)
    const j = (await (await upload(t, cookie)).json()) as {
      id: string
      status: string
      target: string
      targetKey: string
      alternatives: { key: string; label: string }[]
    }
    expect(j.status).toBe('confirm')
    expect(j.alternatives.map((a) => a.label).sort()).toEqual(['agparts', 'deploy-server'])
    expect(rowOf(t, j.id).claude_session).toBeNull()
    const other = j.alternatives.find((a) => a.key !== j.targetKey) as { key: string; label: string }
    const res = await t.req(`/api/app/replies/${j.id}/confirm`, { method: 'POST', cookie, json: { target: other.key } })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'new', target: other.label, changed: true })
    expect(rowOf(t, j.id)).toMatchObject({ status: 'new', route_method: 'manual' })
    const log = logOf(t, j.id)[0]
    // c1 is the freshest session (deploy-server)
    expect(log?.corrected_to).toBe(SID_A)
    expect(log?.target).toBe(SID_B)
    // a second confirm is refused
    expect((await t.req(`/api/app/replies/${j.id}/confirm`, { method: 'POST', cookie, json: {} })).status).toBe(409)
  })

  it('confirming the proposal as it is', async () => {
    const llm = fakeLlm({ target: 'c1', confidence: 0.6, reason: 'guess', text: 'да' })
    const { t, token, cookie } = await ready('да', llm)
    await say(t, token, 'agparts', SID_A)
    await say(t, token, 'deploy-server', SID_B)
    const j = (await (await upload(t, cookie)).json()) as { id: string; status: string }
    expect(j.status).toBe('confirm')
    const res = await t.req(`/api/app/replies/${j.id}/confirm`, { method: 'POST', cookie, json: {} })
    expect(await res.json()).toMatchObject({ status: 'new', changed: false })
    expect(rowOf(t, j.id).claude_session).toBe(SID_B)
  })

  it('cancel a confirm with DELETE; another user cannot confirm', async () => {
    const llm = fakeLlm({ target: 'c1', confidence: 0.6, reason: 'guess', text: 'да' })
    const { t, token, cookie } = await ready('да', llm)
    await say(t, token, 'agparts', SID_A)
    await say(t, token, 'deploy-server', SID_B)
    const j = (await (await upload(t, cookie)).json()) as { id: string }
    await addUser(t, 'b@x.io')
    const other = await login(t, 'b@x.io')
    expect((await t.req(`/api/app/replies/${j.id}/confirm`, { method: 'POST', cookie: other, json: {} })).status).toBe(404)
    expect((await t.req(`/api/app/replies/${j.id}`, { method: 'DELETE', cookie })).status).toBe(200)
    expect(rowOf(t, j.id).status).toBe('cancelled')
  })
})
