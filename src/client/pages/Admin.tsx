import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { get } from '../api/client'
import { PageHead } from '../components/ui'
import { S } from '../i18n'
import { Shell } from '../layouts/Shell'
import { LearnTab } from './admin/LearnTab'
import { LibTab } from './admin/LibTab'
import { LlmTab } from './admin/LlmTab'
import { PresetsTab } from './admin/PresetsTab'
import { type ServerInfo, ServerTab } from './admin/ServerTab'
import { TtsTab } from './admin/TtsTab'
import { UsersTab } from './admin/UsersTab'

type Tab = 'users' | 'tts' | 'llm' | 'learn' | 'lib' | 'presets' | 'server'

export function Admin() {
  const [tab, setTab] = useState<Tab>('users')
  const server = useQuery({ queryKey: ['admin-server'], queryFn: () => get<ServerInfo>('/admin/server'), refetchInterval: 10_000 })
  const tabs: Tab[] = ['users', 'tts', 'llm', 'learn', 'lib', 'presets', 'server']
  return (
    <Shell crumb={S.nav.admin}>
      <PageHead
        title={S.admin.title}
        sub={
          server.data ? S.admin.sub(server.data.users, server.data.engine.stations, server.data.listeners, server.data.version) : undefined
        }
      />
      <div className="ar-tabs" role="tablist">
        {tabs.map((t) => (
          <button
            type="button"
            key={t}
            role="tab"
            aria-selected={tab === t}
            className={`ar-tab${tab === t ? ' on' : ''}`}
            onClick={() => setTab(t)}
          >
            {S.admin.tabs[t]}
          </button>
        ))}
      </div>
      {tab === 'users' && <UsersTab />}
      {tab === 'tts' && <TtsTab />}
      {tab === 'llm' && <LlmTab />}
      {tab === 'learn' && <LearnTab />}
      {tab === 'lib' && <LibTab />}
      {tab === 'presets' && <PresetsTab />}
      {tab === 'server' && <ServerTab />}
    </Shell>
  )
}
