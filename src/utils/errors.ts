import {isAbortError} from 'abort-controller-x'
import {client, recreateClient} from './grpc'
import {logger} from './logger'

export async function reportError(err: any) {
  try {
    if (isAbortError(err)) return
    const message = errorMessage(err)

    // Ignore stream termination errors
    if (message.includes('deadline_exceeded')) return
    if (message.includes('missing EndStreamResponse')) return

    logger.error(message)

    if (message.includes('New streams cannot be created after receiving a GOAWAY')) {
      logger.error('Recreating gRPC client')
      recreateClient()
    }

    await client.reportErrors({errors: [message]})
  } catch (err: any) {
    logger.error(`Failed to report error: ${err.stack || err.message || err}`)
  }
}

export function errorMessage(err: any): string {
  const message: string = err.stack || err.message || `${err}`
  return message
}

// Fly answers a rejected request with "Fly API Error: <status> <text> <body>".
// A 400, 404 or 422 repeats the same rejection, while a 408, 409, 412 or 429 can
// succeed later because a timeout, a conflict, capacity or a rate limit ends.
const PERMANENT_FLY_API_STATUSES = new Set([400, 404, 422])

export function isPermanentFlyApiError(err: unknown): boolean {
  const status = /Fly API Error: (\d{3})\b/.exec(errorMessage(err))?.[1]
  return status ? PERMANENT_FLY_API_STATUSES.has(Number(status)) : false
}
