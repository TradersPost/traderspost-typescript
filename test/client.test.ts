import assert from 'node:assert/strict'
import {
    createServer,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http'
import { test } from 'node:test'
import {
    APIConnectionError,
    APITimeoutError,
    createClient,
    NotFoundError,
    OrderSide,
    OrderTypeValue,
    RateLimitError,
    ServerError,
    TradersPostError,
    ValidationError,
    type StrategiesResource,
    type TradersPostClient,
} from '../src'
import { readFileSync } from 'node:fs'
import { buildClient, withGateway } from '../src/client'
import { VERSION } from '../src/version'
import { fakeClient } from '../src/testing'

interface Seen {
    method: string
    url: string
    key: string | undefined
    authorization: string | undefined
    userAgent: string | undefined
}

interface Reply {
    status: number
    headers?: Record<string, string>
    body: unknown
}

async function serve(
    answer: (request: IncomingMessage, attempt: number) => Reply,
): Promise<{ server: Server; url: string; seen: Seen[] }> {
    const seen: Seen[] = []
    const server = createServer((request, response) => {
        seen.push({
            method: request.method ?? '',
            url: request.url ?? '',
            key: request.headers['idempotency-key'] as string | undefined,
            authorization: request.headers.authorization,
            userAgent: request.headers['user-agent'],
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

const problem = (status: number, code: string, detail: string) => ({
    type: 'about:blank',
    title: 'Problem',
    status,
    code,
    detail,
    request_id: 'req-1',
})

const page = (items: string[], next: string | null) => ({
    data: items.map(id => ({ id, name: id })),
    pagination: { limit: 2, has_more: next !== null, next_cursor: next },
})

const noSleep = async () => undefined
const id = '00000000-0000-4000-8000-000000000000'
const order = {
    symbol: 'AAPL',
    side: OrderSide.Buy,
    orderType: OrderTypeValue.Market,
    quantity: '1',
}

test('a client needs a token: the option, or TRADERSPOST_TOKEN', () => {
    const before = process.env.TRADERSPOST_TOKEN

    try {
        delete process.env.TRADERSPOST_TOKEN
        assert.throws(() => createClient(), /needs an API token/)
        assert.throws(() => createClient({ token: '' }), TypeError)

        process.env.TRADERSPOST_TOKEN = 'from-env'
        assert.ok(createClient().account)
    } finally {
        if (before === undefined) {
            delete process.env.TRADERSPOST_TOKEN
        } else {
            process.env.TRADERSPOST_TOKEN = before
        }
    }
})

test('a 429 is retried after Retry-After; a read carries the token and no Idempotency-Key', async () => {
    const { server, url, seen } = await serve((_request, attempt) =>
        attempt === 1
            ? {
                  status: 429,
                  headers: { 'Retry-After': '1' },
                  body: problem(429, 'rate_limited', 'slow down'),
              }
            : { status: 200, body: page(['a'], null) },
    )
    const slept: number[] = []
    const client = buildClient(
        { token: 't0ken', baseUrl: url, userAgentSuffix: 'my-app/1.0' },
        { sleep: async ms => void slept.push(ms) },
    )

    const result = await client.strategies.list()

    assert.equal(result.data.length, 1)
    assert.deepEqual(slept, [1000])
    assert.equal(seen.length, 2)
    assert.equal(seen[0].authorization, 'Bearer t0ken')
    assert.equal(seen[0].key, undefined)
    assert.match(
        seen[0].userAgent ?? '',
        new RegExp(`^traderspost-typescript/${VERSION} node/\\S+ my-app/1.0$`),
    )
    server.close()
})

test('a write gets an Idempotency-Key that survives the retries, and a 422 raises ValidationError with its fields', async () => {
    const { server, url, seen } = await serve((_request, attempt) =>
        attempt === 1
            ? {
                  status: 503,
                  headers: { 'Retry-After': '0' },
                  body: problem(503, 'unavailable', 'busy'),
              }
            : {
                  status: 422,
                  body: {
                      ...problem(
                          422,
                          'validation_failed',
                          'quantity is required',
                      ),
                      errors: [{ field: 'quantity', message: 'is required' }],
                  },
              },
    )
    const client = buildClient({ token: 't', baseUrl: url }, { sleep: noSleep })

    await assert.rejects(client.strategies.enable({ id }), (error: unknown) => {
        assert.ok(error instanceof ValidationError)
        assert.ok(error instanceof TradersPostError)
        assert.equal(error.status, 422)
        assert.equal(error.code, 'validation_failed')
        assert.equal(error.message, 'quantity is required')
        assert.equal(error.requestId, 'req-1')
        assert.deepEqual(
            error.errors.map(e => [e.field, e.message]),
            [['quantity', 'is required']],
        )
        assert.equal(error.problem?.code, 'validation_failed')
        assert.equal(error.retryable, false)

        return true
    })

    assert.equal(seen.length, 2)
    assert.match(seen[0].key ?? '', /^[0-9a-f-]{36}$/)
    assert.equal(seen[0].key, seen[1].key)
    server.close()
})

test('a caller key is kept, retries stop after maxRetries, and the last answer is raised', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 503,
        headers: { 'Retry-After': '0' },
        body: problem(503, 'unavailable', 'upstream'),
    }))
    const client = buildClient(
        { token: 't', baseUrl: url, maxRetries: 2 },
        { sleep: noSleep },
    )

    await assert.rejects(
        client.strategies.enable({ id, idempotencyKey: 'mine' }),
        (error: unknown) =>
            error instanceof ServerError &&
            error.status === 503 &&
            error.retryable,
    )

    assert.equal(seen.length, 3)
    assert.deepEqual(new Set(seen.map(r => r.key)), new Set(['mine']))
    server.close()
})

test('maxRetries 0 turns retries off; other 4xx answers are never retried', async () => {
    for (const [status, retries] of [
        [429, 0],
        [404, 2],
        [400, 2],
    ] as const) {
        const { server, url, seen } = await serve(() => ({
            status,
            body: problem(status, 'x', 'no'),
        }))
        const client = buildClient(
            { token: 't', baseUrl: url, maxRetries: retries },
            { sleep: noSleep },
        )

        await assert.rejects(client.strategies.get({ id }), TradersPostError)
        assert.equal(seen.length, 1)
        server.close()
    }
})

test('429 raises RateLimitError with retryAfter and 404 NotFoundError', async () => {
    const limited = await serve(() => ({
        status: 429,
        headers: { 'Retry-After': '7' },
        body: problem(429, 'rate_limited', 'slow down'),
    }))
    const client = createClient({
        token: 't',
        baseUrl: limited.url,
        maxRetries: 0,
    })

    await assert.rejects(
        client.strategies.get({ id }),
        (error: unknown) =>
            error instanceof RateLimitError &&
            error.retryAfter === 7 &&
            error.headers?.get('retry-after') === '7',
    )
    limited.server.close()

    const missing = await serve(() => ({
        status: 404,
        body: problem(404, 'not_found', 'no such strategy'),
    }))

    await assert.rejects(
        createClient({ token: 't', baseUrl: missing.url }).strategies.get({
            id,
        }),
        (error: unknown) =>
            error instanceof NotFoundError && error.code === 'not_found',
    )
    missing.server.close()
})

test('a body that is not a problem still raises a typed error, without the body in the message', async () => {
    const { server, url } = await serve(() => ({
        status: 502,
        body: '<html>secret internals</html>',
    }))
    const client = createClient({ token: 't', baseUrl: url, maxRetries: 0 })

    await assert.rejects(client.strategies.get({ id }), (error: unknown) => {
        assert.ok(error instanceof ServerError)
        assert.equal(error.status, 502)
        assert.equal(error.problem, undefined)
        assert.doesNotMatch(error.message, /secret/)

        return true
    })
    server.close()
})

test('a read is retried after any connection failure, then raised as APIConnectionError', async () => {
    let calls = 0
    const failing = (async () => {
        calls++
        throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const client = buildClient(
        { token: 't', baseUrl: 'http://127.0.0.1:1', fetch: failing },
        { sleep: noSleep },
    )

    await assert.rejects(
        client.strategies.get({ id }),
        (error: unknown) =>
            error instanceof APIConnectionError &&
            !(error instanceof APITimeoutError) &&
            error.retryable &&
            error.status === undefined,
    )

    assert.equal(calls, 3)
})

test('a write is retried after a connection that failed before it was sent, under one key, and never after a reset', async () => {
    for (const [code, expected] of [
        ['ECONNREFUSED', 3],
        ['ENOTFOUND', 3],
        ['ECONNRESET', 1],
    ] as const) {
        const keys: (string | null)[] = []
        const failing = (async (_input: unknown, init?: RequestInit) => {
            keys.push(new Headers(init?.headers).get('Idempotency-Key'))
            throw new TypeError('fetch failed', {
                cause: Object.assign(new Error(code), { code }),
            })
        }) as unknown as typeof fetch
        const client = buildClient(
            { token: 't', baseUrl: 'http://127.0.0.1:1', fetch: failing },
            { sleep: noSleep },
        )

        await assert.rejects(
            client.orders.create({ id, body: order }),
            APIConnectionError,
        )

        assert.equal(keys.length, expected, code)
        assert.equal(new Set(keys).size, 1)
    }
})

test('a write is never retried after a bare 502, a 504, a 503 without Retry-After, one that says the outcome is unknown or the key kept; a read is', async () => {
    const replies: [Reply, number, number][] = [
        [{ status: 502, body: problem(502, 'bad_gateway', 'x') }, 1, 3],
        [{ status: 504, body: problem(504, 'timeout', 'x') }, 1, 3],
        [{ status: 503, body: problem(503, 'unavailable', 'x') }, 1, 3],
        [
            {
                status: 503,
                headers: { 'Retry-After': '1' },
                body: {
                    ...problem(503, 'order_outcome_unknown', 'x'),
                    outcome_unknown: true,
                },
            },
            1,
            3,
        ],
        [
            {
                status: 503,
                headers: { 'Retry-After': '1', 'Idempotency-Key-Kept': 'true' },
                body: problem(503, 'unavailable', 'x'),
            },
            1,
            3,
        ],
    ]

    for (const [reply, writes, reads] of replies) {
        const write = await serve(() => reply)
        await assert.rejects(
            buildClient(
                { token: 't', baseUrl: write.url },
                { sleep: noSleep },
            ).orders.create({ id, body: order }),
            TradersPostError,
        )
        assert.equal(write.seen.length, writes)
        write.server.close()

        const read = await serve(() => reply)
        await assert.rejects(
            buildClient(
                { token: 't', baseUrl: read.url },
                { sleep: noSleep },
            ).strategies.get({ id }),
            TradersPostError,
        )
        assert.equal(read.seen.length, reads)
        read.server.close()
    }
})

test('a write that timed out waiting for the answer is not sent again', async () => {
    const server = createServer(() => undefined)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address !== null && typeof address === 'object')
    let requests = 0
    server.on('request', () => requests++)
    const client = buildClient(
        {
            token: 't',
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeout: 50,
        },
        { sleep: noSleep },
    )

    await assert.rejects(
        client.orders.create({ id, body: order }),
        APITimeoutError,
    )
    assert.equal(requests, 1)
    server.closeAllConnections()
    server.close()
})

test('a call that takes longer than the timeout raises APITimeoutError', async () => {
    const server = createServer(
        (_request: IncomingMessage, _response: ServerResponse) => undefined,
    )
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address !== null && typeof address === 'object')
    const client = createClient({
        token: 't',
        baseUrl: `http://127.0.0.1:${address.port}`,
        timeout: 50,
        maxRetries: 0,
    })

    await assert.rejects(client.strategies.get({ id }), APITimeoutError)
    server.closeAllConnections()
    server.close()
})

test('an aborted signal stops the call, and is not retried', async () => {
    const server = createServer(() => undefined)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address !== null && typeof address === 'object')
    const client = createClient({
        token: 't',
        baseUrl: `http://127.0.0.1:${address.port}`,
    })
    const controller = new AbortController()
    const call = client.strategies.get({ id }, { signal: controller.signal })

    setTimeout(() => controller.abort(), 20)

    await assert.rejects(call, (error: unknown) => {
        assert.ok(!(error instanceof TradersPostError))
        assert.equal((error as Error).name, 'AbortError')

        return true
    })
    server.closeAllConnections()
    server.close()
})

test('the injected fetch carries every call', async () => {
    let calls = 0
    const fake = (async () => {
        calls++

        return new Response(JSON.stringify(page(['a'], null)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })
    }) as unknown as typeof fetch
    const client = createClient({ token: 't', fetch: fake })

    await client.strategies.list()

    assert.equal(calls, 1)
})

test('listAll follows next_cursor until has_more is false', async () => {
    const { server, url, seen } = await serve(request =>
        request.url?.includes('cursor=c2')
            ? { status: 200, body: page(['c'], null) }
            : { status: 200, body: page(['a', 'b'], 'c2') },
    )
    const client = createClient({ token: 't', baseUrl: url })
    const ids: string[] = []

    for await (const strategy of client.strategies.listAll()) {
        ids.push(strategy.id)
    }

    assert.deepEqual(ids, ['a', 'b', 'c'])
    assert.equal(seen.length, 2)
    server.close()
})

test('a write answers its result and its preview method answers the preview', async () => {
    const { server, url, seen } = await serve(request =>
        request.url?.includes('dry_run=true')
            ? {
                  status: 200,
                  body: {
                      dry_run: true,
                      result: null,
                      preview: {
                          would_change: [{ id: 'a', name: 'A' }],
                          unchanged: [],
                          not_found: [],
                      },
                  },
              }
            : {
                  status: 200,
                  body: {
                      dry_run: false,
                      result: { id: 'a', enabled: true, changed: true },
                      preview: null,
                  },
              },
    )
    const client = createClient({ token: 't', baseUrl: url })

    const result = await client.strategies.enable({ id })
    const preview = await client.strategies.previewEnable({ id })

    assert.equal(result.changed, true)
    assert.equal(preview.wouldChange[0].name, 'A')
    assert.doesNotMatch(seen[0].url, /dry_run/)
    assert.match(seen[1].url, /dry_run=true/)
    server.close()
})

test('an answer that is not the variant asked for raises an error instead of a wrong value', async () => {
    const { server, url } = await serve(() => ({
        status: 200,
        body: { dry_run: true, result: null, preview: {} },
    }))

    await assert.rejects(
        createClient({ token: 't', baseUrl: url }).strategies.enable({ id }),
        (error: unknown) =>
            error instanceof TradersPostError &&
            error.code === 'unexpected_response',
    )
    server.close()
})

test('code that takes a client can be tested with an object that implements the part it uses', async () => {
    async function enabledNames(
        client: Pick<TradersPostClient, 'strategies'>,
    ): Promise<string[]> {
        const names: string[] = []

        for await (const strategy of client.strategies.listAll({
            enabled: true,
        })) {
            names.push(strategy.name)
        }

        return names
    }

    const strategies = {
        async *listAll() {
            yield { id: '1', name: 'Momentum' }
        },
    } as unknown as StrategiesResource

    assert.deepEqual(await enabledNames({ strategies }), ['Momentum'])
})

test('VERSION is the version of package.json', () => {
    const pkg = JSON.parse(
        readFileSync(`${__dirname}/../../package.json`, 'utf8'),
    ) as { version: string }

    assert.equal(VERSION, pkg.version)
})

test('enums accept string literals, and optional properties accept undefined', async () => {
    const { server, url } = await serve(() => ({
        status: 200,
        body: page([], null),
    }))
    const client = createClient({ token: 't', baseUrl: url })

    await client.orders.list({ id, status: 'open', limit: undefined })
    await client.strategies.list({ owned: undefined })
    server.close()
})

test('onResponse reports the answer of a call after its retries, with the replay and request id', async () => {
    const { server, url } = await serve(
        (_request, attempt): Reply =>
            attempt === 1
                ? {
                      status: 429,
                      headers: { 'Retry-After': '0' },
                      body: problem(429, 'rate_limited', 'x'),
                  }
                : {
                      status: 200,
                      headers: {
                          'Idempotent-Replayed': 'true',
                          'X-Request-Id': 'req-9',
                      },
                      body: page([], null),
                  },
    )
    const infos: unknown[] = []
    const call: unknown[] = []
    const client = buildClient(
        { token: 't', baseUrl: url, onResponse: info => infos.push(info) },
        { sleep: noSleep },
    )

    await client.strategies.list({}, { onResponse: info => call.push(info) })

    assert.equal(infos.length, 1)
    assert.equal(call.length, 1)
    assert.deepEqual(
        [
            (infos[0] as { replayed: boolean }).replayed,
            (infos[0] as { requestId: string }).requestId,
            (infos[0] as { attempts: number }).attempts,
        ],
        [true, 'req-9', 2],
    )
    server.close()
})

test('a connection error names its cause, and a body that is not a problem gives its message', async () => {
    const closed = await serve(() => ({ status: 200, body: {} }))
    closed.server.close()

    await assert.rejects(
        createClient({
            token: 't',
            baseUrl: closed.url,
            maxRetries: 0,
        }).strategies.get({ id }),
        (error: unknown) =>
            error instanceof APIConnectionError &&
            /ECONNREFUSED/.test(error.message) &&
            error.cause instanceof Error,
    )

    const { server, url } = await serve(() => ({
        status: 500,
        headers: { 'X-Request-Id': 'req-5' },
        body: { success: false, message: 'Internal server error' },
    }))

    await assert.rejects(
        createClient({
            token: 't',
            baseUrl: url,
            maxRetries: 0,
        }).strategies.get({ id }),
        (error: unknown) =>
            error instanceof ServerError &&
            error.message === 'Internal server error' &&
            error.requestId === 'req-5',
    )
    server.close()
})

test('TRADERSPOST_BASE_URL is the default base url, and an option wins', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 200,
        body: page([], null),
    }))
    const before = process.env.TRADERSPOST_BASE_URL

    try {
        process.env.TRADERSPOST_BASE_URL = url
        await createClient({ token: 't' }).strategies.list()
        assert.equal(seen.length, 1)
    } finally {
        if (before === undefined) delete process.env.TRADERSPOST_BASE_URL
        else process.env.TRADERSPOST_BASE_URL = before
    }

    server.close()
})

test('TRADERSPOST_GATEWAY_URL is the default gateway of a stream, and an option wins', () => {
    const before = process.env.TRADERSPOST_GATEWAY_URL

    try {
        process.env.TRADERSPOST_GATEWAY_URL = 'wss://env.example:1'
        assert.equal(withGateway(undefined).gatewayUrl, 'wss://env.example:1')
        assert.equal(
            withGateway({ gatewayUrl: 'wss://mine.example' }).gatewayUrl,
            'wss://mine.example',
        )
        delete process.env.TRADERSPOST_GATEWAY_URL
        assert.equal(withGateway(undefined).gatewayUrl, undefined)
    } finally {
        if (before === undefined) delete process.env.TRADERSPOST_GATEWAY_URL
        else process.env.TRADERSPOST_GATEWAY_URL = before
    }
})

test('an optional body that is left out is sent as an empty object', async () => {
    let body = ''
    const fake = (async (_input: unknown, init?: RequestInit) => {
        body = String(init?.body)

        return new Response(
            JSON.stringify({ dry_run: false, result: {}, preview: null }),
            {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            },
        )
    }) as unknown as typeof fetch

    await createClient({ token: 't', fetch: fake }).connectionAccounts.enable({
        id,
    })

    assert.equal(body, '{}')
})

test('fakeClient uses what is stubbed and throws on the rest', async () => {
    const client = fakeClient({
        strategies: { get: async () => ({ id: 'x' }) as never },
    })

    assert.deepEqual(await client.strategies.get({ id }), { id: 'x' })
    assert.throws(() => client.account.get(), /not stubbed/)
})

test('a list of symbols may be an array, and is sent comma separated', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 200,
        body: page([], null),
    }))

    await createClient({ token: 't', baseUrl: url }).orders.list({
        id,
        symbols: ['AAPL', 'MSFT'],
    })

    assert.match(seen[0].url, /symbols=AAPL(,|%2C)MSFT/)
    server.close()
})

test('an order write is retried after a 429 only, never after a 503 with Retry-After', async () => {
    const answers: [number, number][] = [
        [429, 3],
        [503, 1],
    ]

    for (const [status, expected] of answers) {
        const { server, url, seen } = await serve(() => ({
            status,
            headers: { 'Retry-After': '0' },
            body: problem(status, 'x', 'no'),
        }))
        const client = buildClient(
            { token: 't', baseUrl: url },
            { sleep: noSleep },
        )

        await assert.rejects(
            client.orders.create({ id, body: order }),
            TradersPostError,
        )
        assert.equal(seen.length, expected)
        server.close()
    }
})
