import { useMutation, useQueryClient } from '@tanstack/react-query'
import { patch } from '../api/client'
import { useErrorToast } from '../components/ui'

// Saves the station settings of the user (PATCH /app/settings) and refetches the radio state.
// `alsoLive`: the change shows on the live status too (levels).
export function useSaveSettings<T extends object = Record<string, unknown>>(opts: { alsoLive?: boolean } = {}) {
  const qc = useQueryClient()
  const fail = useErrorToast()
  return useMutation({
    mutationFn: (b: T) => patch('/app/settings', b),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['radio'] })
      if (opts.alsoLive) qc.invalidateQueries({ queryKey: ['live'] })
    },
    onError: fail,
  })
}
