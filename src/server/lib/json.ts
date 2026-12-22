// JSON stored in a text column: the parsed value, or the fallback when the column is empty or not valid JSON.
export const parseJson = <T>(s: string | null | undefined, fallback: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : fallback
  } catch {
    return fallback
  }
}
