import { DateTime } from "effect"

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

export const pct = (value: number): string => `${Math.round(value)}%`

export const span = (millis: number): string => {
  const minutes = Math.max(0, Math.round(millis / MINUTE))
  if (minutes === 0) return "<1m"
  if (minutes < 60) return `${minutes}m`
  if (minutes < 180) {
    const rest = minutes % 60
    return `${Math.floor(minutes / 60)}h${rest === 0 ? "" : `${rest}m`}`
  }
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`
}

const pad = (n: number) => String(n).padStart(2, "0")

export const stamp = (millis: number): string => {
  const p = DateTime.toParts(DateTime.makeZonedUnsafe(millis, { timeZone: DateTime.zoneMakeLocal() }))
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`
}

export const isPlainArg = (arg: string): boolean => /^[\w/.,:@+=-]+$/.test(arg)

export const shellQuote = (arg: string): string =>
  isPlainArg(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`

export const tilde = (file: string, home: string): string => {
  if (file === home) return "~"
  return file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file
}
