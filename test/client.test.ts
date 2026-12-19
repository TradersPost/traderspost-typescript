import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { test } from 'node:test'
import { createClient, ProblemError } from '../src'

interface Seen {
    method: string
    url: string
    key: string | undefined
    authorization: string | undefined
}

async function serve(
    answer: (
        request: IncomingMessage,
        attempt: number,
    ) => { status: number; headers?: Record<string, string>; body: unknown },
): Promise<{ server: Server; url: string; seen: Seen[] }> {
    const seen: Seen[] = []
    const server = createServer((request, response) => {
        seen.push({
            method: request.method ?? '',
            url: request.url ?? '',
            key: request.headers['idempotency-key'] as string | undefined,
            authorization: request.headers.authorization,
        })

        const reply = answer(request, seen.length)
        response.writeHead(reply.status, {
            'Content-Type': 'application/json',
            ...reply.headers,
        })
        response.end(JSON.stringify(reply.body))
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address !== null && typeof address === 'object')

    return { server, url: `http://127.0.0.1:${address.port}`, seen }
}

const page = (items: string[], next: string | null) => ({
    data: items.map(id => ({ id, name: id })),
    pagination: { limit: 2, has_more: next !== null, next_cursor: next },
})

test('a 429 is retried after Retry-After and a read carries no Idempotency-Key', async () => {
    const { server, url, seen } = await serve((_request, attempt) =>
        attempt === 1
            ? {
                  status: 429,
                  headers: { 'Retry-After': '1' },
                  body: { code: 'rate_limited' },
              }
            : { status: 200, body: page(['a'], null) },
    )
    const slept: number[] = []
    const client = createClient({
        token: 't0ken',
        baseUrl: url,
        sleep: async ms => void slept.push(ms),
    })

    const result = await client.strategies.list({})

    assert.equal(result.data.length, 1)
    assert.deepEqual(slept, [1000])
    assert.equal(seen.length, 2)
    assert.equal(seen[0].authorization, 'Bearer t0ken')
    assert.equal(seen[0].key, undefined)
    server.close()
})

test('a write gets an Idempotency-Key that survives a retry, and a problem answer raises ProblemError with its code', async () => {
    const { server, url, seen } = await serve((_request, attempt) =>
        attempt === 1
            ? {
                  status: 503,
                  headers: { 'Retry-After': '0' },
                  body: { code: 'unavailable' },
              }
            : {
                  status: 422,
                  body: {
                      code: 'validation_failed',
                      detail: 'quantity is required',
                  },
              },
    )
    const client = createClient({
        token: 't',
        baseUrl: url,
        sleep: async () => undefined,
    })

    await assert.rejects(
        client.orders.create({
            id: '00000000-0000-4000-8000-000000000000',
            createOrderInput: {} as never,
            dryRun: true,
        }),
        (error: unknown) =>
            error instanceof ProblemError &&
            error.code === 'validation_failed' &&
            error.status === 422 &&
            error.message === 'quantity is required',
    )

    assert.equal(seen.length, 2)
    assert.match(seen[0].key ?? '', /^[0-9a-f-]{36}$/)
    assert.equal(seen[0].key, seen[1].key)
    assert.match(seen[0].url, /dry_run=true/)
    server.close()
})

test('a caller key is kept, and retries stop after maxRetries', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 503,
        headers: { 'Retry-After': '0' },
        body: { code: 'unavailable' },
    }))
    const client = createClient({
        token: 't',
        baseUrl: url,
        maxRetries: 2,
        sleep: async () => undefined,
    })

    await assert.rejects(
        client.orders.create({
            id: '00000000-0000-4000-8000-000000000000',
            createOrderInput: {} as never,
            idempotencyKey: 'mine',
        }),
        ProblemError,
    )

    assert.equal(seen.length, 3)
    assert.deepEqual(
        new Set(seen.map(request => request.key)),
        new Set(['mine']),
    )
    server.close()
})

test('paginate follows next_cursor until has_more is false', async () => {
    const { server, url, seen } = await serve(request =>
        request.url?.includes('cursor=c2')
            ? { status: 200, body: page(['c'], null) }
            : { status: 200, body: page(['a', 'b'], 'c2') },
    )
    const client = createClient({ token: 't', baseUrl: url })
    const ids: string[] = []

    for await (const strategy of client.paginate(client.strategies.list, {})) {
        ids.push(strategy.id)
    }

    assert.deepEqual(ids, ['a', 'b', 'c'])
    assert.equal(seen.length, 2)
    server.close()
})

test('a 503 without Retry-After, or one that says the outcome is unknown, is not retried', async () => {
    for (const reply of [
        { status: 503, body: { code: 'unavailable' } },
        {
            status: 503,
            headers: { 'Retry-After': '1' },
            body: { code: 'order_outcome_unknown', outcome_unknown: true },
        },
    ]) {
        const { server, url, seen } = await serve(() => reply)
        const client = createClient({
            token: 't',
            baseUrl: url,
            sleep: async () => undefined,
        })

        await assert.rejects(
            client.orders.create({
                id: '00000000-0000-4000-8000-000000000000',
                createOrderInput: {} as never,
            }),
            ProblemError,
        )

        assert.equal(seen.length, 1)
        server.close()
    }
})
