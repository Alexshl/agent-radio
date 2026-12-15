// Short spoken confirmations of where a routed reply went (8 interface languages).
const SENT: Record<string, string> = {
  ru: 'Отправил в {x}',
  uk: 'Надіслав у {x}',
  en: 'Sent to {x}',
  lv: 'Nosūtīju uz {x}',
  et: 'Saatsin sessiooni {x}',
  lt: 'Išsiunčiau į {x}',
  de: 'An {x} gesendet',
  sv: 'Skickade till {x}',
}
const CONFIRM: Record<string, string> = {
  ru: 'Отвечаю в {x}, верно?',
  uk: 'Відповідаю в {x}, так?',
  en: 'Replying to {x}, right?',
  lv: 'Atbildu uz {x}, vai pareizi?',
  et: 'Vastan sessioonile {x}, õige?',
  lt: 'Atsakau į {x}, teisingai?',
  de: 'Antworte an {x}, richtig?',
  sv: 'Svarar till {x}, stämmer det?',
}

export function announceText(lang: string, kind: 'sent' | 'confirm', label: string): string {
  const table = kind === 'sent' ? SENT : CONFIRM
  return (table[lang] ?? (table.en as string)).replace('{x}', label)
}
