import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

/** Live read of the setting. `dir` is the data folder; the file is `provider.log` inside it. */
export interface ProviderWireLog {
  enabled(): boolean
  dir: string
}

export interface ProviderLogMeta {
  dir: string
  providerId: string
  path: string
  request: string
}

const FILE = 'provider.log'

let chain: Promise<void> = Promise.resolve()

function enqueue(job: () => Promise<void>): void {
  chain = chain.then(job).catch(() => undefined)
}

/** Resolves when every record queued so far has been written. */
export function providerLogSettled(): Promise<void> {
  return chain
}

async function writeRecord(meta: ProviderLogMeta, status: number | string, response: string): Promise<void> {
  // shortcut: file grows until the switch is off, add a size cap if that becomes a problem.
  const text = [`--- ${new Date().toISOString()} ${meta.providerId} ${meta.path} ${status}`, meta.request, '---', response, ''].join('\n')
  await mkdir(meta.dir, { recursive: true })
  await appendFile(join(meta.dir, FILE), text)
}

/**
 * Returns a response whose body the caller still reads. The copy is saved with the request body.
 * A write failure does not change the response.
 */
export function teeProviderResponse(res: Response, meta: ProviderLogMeta): Response {
  if (!res.body) {
    enqueue(() => writeRecord(meta, res.status, '').catch(() => undefined))
    return res
  }
  let live: ReadableStream<Uint8Array>
  let copy: ReadableStream<Uint8Array>
  try {
    ;[live, copy] = res.body.tee()
  } catch {
    return res
  }
  const done = new Response(copy).text().catch(() => '')
  enqueue(async () => {
    await writeRecord(meta, res.status, await done).catch(() => undefined)
  })
  try {
    return new Response(live, { status: res.status, statusText: res.statusText, headers: res.headers })
  } catch {
    return new Response(live, { status: res.status, statusText: res.statusText })
  }
}

/** Records a send that never got a response. A write failure is ignored. */
export function logProviderFailure(meta: ProviderLogMeta, error: string): void {
  enqueue(() => writeRecord(meta, 'error', error).catch(() => undefined))
}
