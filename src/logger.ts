import * as winston from 'winston'

/** An API may answer with the request, key included. */
export function redactSecrets(text: string): string {
  const key = process.env.GENERATION_API_KEY ?? ''
  // A few characters are a placeholder for a local model, not a secret
  const secrets = key.length < 8 ? [] : [key, encodeURIComponent(key)]
  return secrets
    .reduce((result, secret) => result.replaceAll(secret, '[redacted]'), text)
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{16,}/gi, '$1 [redacted]')
    .replace(/(:\/\/)[^\s/@"']+@/g, '$1[redacted]@')
}

const redact = winston.format((info) => {
  info.message = redactSecrets(String(info.message))
  return info
})

const consoleFormat = winston.format.combine(
  winston.format.timestamp({ format: 'HH:mm:ss' }),
  winston.format.printf((info) => {
    const level = info.level.toUpperCase().padEnd(5)
    return `${info.timestamp} ${level} ${info.message}`
  }),
)

const fileFormat = winston.format.combine(
  winston.format.timestamp({ format: 'DD/MM/YYYY HH:mm:ss' }),
  winston.format.printf(
    (info) =>
      `${JSON.stringify({
        date: info.timestamp,
        level: info.level,
        message: info.message,
      })}`,
  ),
)

export const logger = winston.createLogger({
  format: redact(),
  transports: [
    new winston.transports.Console({ format: consoleFormat }),
    new winston.transports.File({
      filename: 'all.log',
      format: fileFormat,
    }),
  ],
})
