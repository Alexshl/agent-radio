import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { del, get, post, put } from '../../api/client'
import { useToast } from '../../components/Toast'
import { ErrorBox, Loading, Switch, useErrorToast } from '../../components/ui'
import { S } from '../../i18n'

interface LlmData {
  provider: string
  model: string
  webSearch: boolean
  dailyLimit: number
  usage: { calls: number; tokensIn: number; tokensOut: number; cap: number }
  localUrl: string
  providers: { id: string; label: string; hasKey: boolean; configured: boolean }[]
}

// what a provider starts with when the admin switches to it (they can pick another one from the list)
const LLM_DEFAULT_MODEL: Record<string, string> = {
  anthropic: 'claude-haiku-5-5',
  local: 'gemma4-e4b',
}

export function LlmTab() {
  const qc = useQueryClient()
  const toast = useToast()
  const fail = useErrorToast()
  const q = useQuery({ queryKey: ['admin-llm'], queryFn: () => get<LlmData>('/admin/llm') })
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [url, setUrl] = useState('')
  const [limit, setLimit] = useState('')
  const [key, setKey] = useState('')
  useEffect(() => {
    if (!q.data) return
    setProvider(q.data.provider)
    setModel(q.data.model)
    setUrl(q.data.localUrl)
    setLimit(String(q.data.dailyLimit))
  }, [q.data])
  const models = useQuery({
    queryKey: ['admin-llm-models', provider, q.data?.providers.find((p) => p.id === provider)?.configured, q.data?.localUrl],
    queryFn: () => get<{ models: string[] }>(`/admin/llm/${provider}/models`),
    enabled: !!provider && !!q.data?.providers.find((p) => p.id === provider)?.configured,
  })
  const refresh = () => qc.invalidateQueries({ queryKey: ['admin-llm'] })
  const saveM = useMutation({
    mutationFn: async () => {
      if (key) await put(`/admin/llm/${provider}/key`, { key })
      await put('/admin/llm', {
        provider,
        model: model || undefined,
        dailyLimit: Number(limit) >= 0 && limit !== '' ? Number(limit) : undefined,
        localUrl: provider === 'local' && url ? url : undefined,
      })
    },
    onSuccess: () => {
      setKey('')
      refresh()
      qc.invalidateQueries({ queryKey: ['admin-llm-models'] })
    },
    onError: fail,
  })
  const removeM = useMutation({ mutationFn: () => del(`/admin/llm/${provider}/key`), onSuccess: refresh, onError: fail })
  const webM = useMutation({ mutationFn: (v: boolean) => put('/admin/llm', { webSearch: v }), onSuccess: refresh, onError: fail })
  const testM = useMutation({
    mutationFn: () => post<{ ok: boolean; ms?: number; error?: string }>('/admin/llm/test'),
    onSuccess: (r) => (r.ok ? toast(S.admin.llm.testOk(r.ms ?? 0)) : toast(`${S.admin.llm.testFail}: ${r.error ?? ''}`, 'danger')),
    onError: fail,
  })
  if (q.isLoading) return <Loading />
  if (q.isError || !q.data) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />
  const cur = q.data.providers.find((p) => p.id === provider)
  const isLocal = provider === 'local'
  // a select of the provider's models; the current one stays listed even when the provider does not report it
  const listed = models.data?.models ?? []
  const modelOptions = listed.length && model && !listed.includes(model) ? [model, ...listed] : listed
  return (
    <div className="ar-two">
      <section className="card">
        <div className="card-h">{S.admin.llm.title}</div>
        <form
          className="card-b stack"
          style={{ gap: 12 }}
          onSubmit={(e) => {
            e.preventDefault()
            saveM.mutate()
          }}
        >
          <div className="muted" style={{ fontSize: 12.5 }}>
            {S.admin.llm.hint}
          </div>
          <div className="field">
            <label htmlFor="llm-provider">{S.admin.llm.provider}</label>
            <select
              id="llm-provider"
              className="inp"
              value={provider}
              onChange={(e) => {
                const v = e.target.value
                setProvider(v)
                // the saved model belongs to the saved provider; another provider starts from its own default
                setModel(v === q.data?.provider ? (q.data?.model ?? '') : (LLM_DEFAULT_MODEL[v] ?? ''))
              }}
            >
              {q.data.providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            <div className="row" style={{ gap: 8 }}>
              <span className={`bdg${cur?.configured ? ' t-success' : ''}`}>
                {cur?.configured ? S.admin.tts.connected : S.admin.tts.notConfigured}
              </span>
            </div>
          </div>
          {isLocal && (
            <div className="field">
              <label htmlFor="llm-url">{S.admin.llm.baseUrl}</label>
              <input id="llm-url" className="inp mono" value={url} onChange={(e) => setUrl(e.target.value)} />
              <span className="msg muted">{S.admin.llm.baseUrlHint}</span>
            </div>
          )}
          <div className="field">
            <label htmlFor="llm-key">{S.admin.llm.apiKey}</label>
            <input
              id="llm-key"
              className="inp mono"
              type="password"
              autoComplete="off"
              placeholder={cur?.hasKey ? '••••••••' : ''}
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
            <span className="msg muted">
              {cur?.hasKey ? `${S.admin.llm.keySet}. ` : ''}
              {S.admin.llm.keyHint}
            </span>
          </div>
          <div className="field">
            <label htmlFor="llm-model">{S.admin.llm.model}</label>
            {modelOptions.length > 0 ? (
              <select id="llm-model" className="inp mono" value={model} onChange={(e) => setModel(e.target.value)}>
                {!model && <option value="">—</option>}
                {modelOptions.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            ) : (
              <input id="llm-model" className="inp mono" value={model} onChange={(e) => setModel(e.target.value)} />
            )}
            <span className="msg muted">{S.admin.llm.modelHint}</span>
          </div>
          <div className="field">
            <label htmlFor="llm-limit">{S.admin.llm.dailyLimit}</label>
            <input id="llm-limit" className="inp mono" type="number" min={0} value={limit} onChange={(e) => setLimit(e.target.value)} />
            <span className="msg muted">{S.admin.llm.usage(q.data.usage.calls, q.data.usage.cap)}</span>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button type="submit" className="btn primary sm" disabled={saveM.isPending}>
              {S.admin.llm.save}
            </button>
            <button type="button" className="btn sm" disabled={testM.isPending} onClick={() => testM.mutate()}>
              {testM.isPending ? S.admin.llm.testing : S.admin.llm.test}
            </button>
            {cur?.hasKey && (
              <button type="button" className="btn sm danger" onClick={() => removeM.mutate()}>
                {S.admin.llm.removeKey}
              </button>
            )}
          </div>
        </form>
      </section>
      <section className="card">
        <div className="card-b stack" style={{ gap: 12 }}>
          <div className="row between" style={{ gap: 12 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 550 }}>{S.admin.llm.webSearch}</div>
              <div className="muted" style={{ fontSize: 12 }}>
                {S.admin.llm.webSearchHint}
              </div>
            </div>
            <Switch
              on={q.data.webSearch}
              onChange={(v) => webM.mutate(v)}
              label={S.admin.llm.webSearch}
              disabled={q.data.provider !== 'anthropic'}
            />
          </div>
        </div>
      </section>
    </div>
  )
}
