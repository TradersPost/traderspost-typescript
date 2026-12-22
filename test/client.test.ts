import assert from 'node:assert/strict'
import {
    createServer,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http'
import { test } from 'node:test'
import {
    ApiError,
    APIConnectionError,
    AuthenticationError,
    BadRequestError,
    ConfigurationError,
    ConflictError,
    PermissionDeniedError,
    InvalidArgumentError,
    PaymentRequiredError,
    APITimeoutError,
    createClient,
    NotFoundError,
    OrderSide,
    OrderType,
    RateLimitError,
    ServerError,
    TradersPostError,
    ValidationError,
    type StrategiesResource,
    TradersPostClient,
} from '../src'
import { readFileSync } from 'node:fs'
import { inspect } from 'node:util'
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

const id = '00000000-0000-4000-8000-000000000000'
const order = {
    symbol: 'AAPL',
    side: OrderSide.Buy,
    orderType: OrderType.Market,
    quantity: '1',
}

test('a client needs a token: the option, or TRADERSPOST_TOKEN', () => {
    const before = process.env.TRADERSPOST_TOKEN

    try {
        delete process.env.TRADERSPOST_TOKEN
        assert.throws(() => createClient(), /needs an API token/)
        assert.throws(() => createClient({ token: '' }), ConfigurationError)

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

test('a 429 is raised at once, not waited for or sent again; a read carries the token and no Idempotency-Key', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 429,
        headers: { 'Retry-After': '30' },
        body: problem(429, 'rate_limited', 'slow down'),
    }))
    const client = createClient({
        token: 't0ken',
        baseUrl: url,
        userAgentSuffix: 'my-app/1.0',
    })
    const started = Date.now()

    await assert.rejects(
        client.strategies.list(),
        (error: unknown) =>
            error instanceof RateLimitError &&
            error.retryAfter === 30 &&
            error.idempotencyKey === undefined,
    )

    assert.ok(Date.now() - started < 5000)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].authorization, 'Bearer t0ken')
    assert.equal(seen[0].key, undefined)
    assert.match(
        seen[0].userAgent ?? '',
        new RegExp(`^traderspost-typescript/${VERSION} node/\\S+ my-app/1.0$`),
    )
    server.close()
})

test('a write gets an Idempotency-Key, and a 422 raises ValidationError with its fields, the key, the body and the headers', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 422,
        headers: { 'X-Custom': 'yes' },
        body: {
            ...problem(422, 'validation_failed', 'quantity is required'),
            errors: [{ field: 'quantity', message: 'is required' }],
        },
    }))
    const client = createClient({ token: 't', baseUrl: url })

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
        assert.equal(error.headers?.get('x-custom'), 'yes')
        assert.equal(error.headers?.get('content-type'), 'application/json')
        assert.deepEqual(JSON.parse(error.body ?? ''), {
            ...problem(422, 'validation_failed', 'quantity is required'),
            errors: [{ field: 'quantity', message: 'is required' }],
        })
        assert.equal(error.idempotencyKey, seen[0].key)

        return true
    })

    assert.equal(seen.length, 1)
    assert.match(seen[0].key ?? '', /^[0-9a-f-]{36}$/)
    server.close()
})

test('a caller key is sent and is on the error; a 503 is raised once', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 503,
        headers: { 'Retry-After': '0' },
        body: problem(503, 'unavailable', 'upstream'),
    }))
    const client = createClient({ token: 't', baseUrl: url })

    await assert.rejects(
        client.strategies.enable({ id, idempotencyKey: 'mine' }),
        (error: unknown) =>
            error instanceof ServerError &&
            error.status === 503 &&
            error.retryable &&
            error.idempotencyKey === 'mine' &&
            error.retryAfter === 0,
    )

    assert.deepEqual(
        seen.map(r => r.key),
        ['mine'],
    )
    server.close()
})

test('no answer is ever sent again by the SDK', async () => {
    for (const status of [429, 503, 404, 400, 500]) {
        const { server, url, seen } = await serve(() => ({
            status,
            headers: { 'Retry-After': '0' },
            body: problem(status, 'x', 'no'),
        }))
        const client = createClient({ token: 't', baseUrl: url })

        await assert.rejects(client.strategies.get({ id }), TradersPostError)
        await assert.rejects(client.strategies.enable({ id }), TradersPostError)
        assert.equal(seen.length, 2, String(status))
        server.close()
    }
})

test('retryAfter is read from delay-seconds and from an HTTP date, and is undefined when absent or not understood', async () => {
    const date = new Date(Date.now() + 20_000).toUTCString()
    const cases: [
        string | undefined,
        (value: number | undefined) => boolean,
    ][] = [
        ['7', value => value === 7],
        ['0', value => value === 0],
        [date, value => value !== undefined && value > 15 && value <= 20],
        [new Date(Date.now() - 20_000).toUTCString(), value => value === 0],
        ['soon', value => value === undefined],
        [undefined, value => value === undefined],
    ]

    for (const [header, check] of cases) {
        const { server, url } = await serve(() => ({
            status: 429,
            headers: (header === undefined
                ? {}
                : { 'Retry-After': header }) as Record<string, string>,
            body: problem(429, 'rate_limited', 'x'),
        }))

        await assert.rejects(
            createClient({ token: 't', baseUrl: url }).strategies.get({ id }),
            (error: unknown) =>
                error instanceof RateLimitError && check(error.retryAfter),
            String(header),
        )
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
    const client = createClient({ token: 't', baseUrl: url })

    await assert.rejects(client.strategies.get({ id }), (error: unknown) => {
        assert.ok(error instanceof ServerError)
        assert.equal(error.status, 502)
        assert.equal(error.problem, undefined)
        assert.doesNotMatch(error.message, /secret/)

        return true
    })
    server.close()
})

test('a failed read is raised as APIConnectionError after one try', async () => {
    let calls = 0
    const failing = (async () => {
        calls++
        throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const client = createClient({
        token: 't',
        baseUrl: 'http://127.0.0.1:1',
        fetch: failing,
    })

    await assert.rejects(
        client.strategies.get({ id }),
        (error: unknown) =>
            error instanceof APIConnectionError &&
            !(error instanceof APITimeoutError) &&
            error.retryable &&
            !error.outcomeUnknown,
    )

    assert.equal(calls, 1)
})

test('a write is sent once; a connection that failed before it was sent is advised repeatable, with the key', async () => {
    for (const [code, expected] of [
        ['ECONNREFUSED', true],
        ['ENOTFOUND', true],
        ['ECONNRESET', false],
    ] as const) {
        const keys: (string | null)[] = []
        const failing = (async (_input: unknown, init?: RequestInit) => {
            keys.push(new Headers(init?.headers).get('Idempotency-Key'))
            throw new TypeError('fetch failed', {
                cause: Object.assign(new Error(code), { code }),
            })
        }) as unknown as typeof fetch
        const client = createClient({
            token: 't',
            baseUrl: 'http://127.0.0.1:1',
            fetch: failing,
        })

        await assert.rejects(
            client.orders.create({ id, body: order }),
            (error: unknown) =>
                error instanceof APIConnectionError &&
                error.retryable === expected &&
                error.idempotencyKey === keys[0],
            code,
        )

        assert.equal(keys.length, 1, code)
        assert.match(keys[0] ?? '', /^[0-9a-f-]{36}$/)
    }
})

test('a write is sent once after a bare 502, a 504, a 503 without Retry-After, one that says the outcome is unknown or the key kept; a read is sent once too', async () => {
    const replies: [Reply, number][] = [
        [{ status: 502, body: problem(502, 'bad_gateway', 'x') }, 1],
        [{ status: 504, body: problem(504, 'timeout', 'x') }, 1],
        [{ status: 503, body: problem(503, 'unavailable', 'x') }, 1],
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
        ],
        [
            {
                status: 503,
                headers: { 'Retry-After': '1', 'Idempotency-Key-Kept': 'true' },
                body: problem(503, 'unavailable', 'x'),
            },
            1,
        ],
    ]

    for (const [reply, writes] of replies) {
        const write = await serve(() => reply)
        await assert.rejects(
            createClient({ token: 't', baseUrl: write.url }).orders.create({
                id,
                body: order,
            }),
            TradersPostError,
        )
        assert.equal(write.seen.length, writes)
        write.server.close()

        const read = await serve(() => reply)
        await assert.rejects(
            createClient({ token: 't', baseUrl: read.url }).strategies.get({
                id,
            }),
            TradersPostError,
        )
        assert.equal(read.seen.length, writes)
        read.server.close()
    }
})

test('a write that timed out waiting for the answer is not sent again, and the error has its key', async () => {
    const server = createServer(() => undefined)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address !== null && typeof address === 'object')
    let requests = 0
    server.on('request', () => requests++)
    const client = createClient({
        token: 't',
        baseUrl: `http://127.0.0.1:${address.port}`,
        timeout: 50,
    })

    await assert.rejects(
        client.orders.create({ id, body: order }),
        (error: unknown) =>
            error instanceof APITimeoutError &&
            /^[0-9a-f-]{36}$/.test(error.idempotencyKey ?? ''),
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
    })

    await assert.rejects(client.strategies.get({ id }), APITimeoutError)
    server.closeAllConnections()
    server.close()
})

test('an aborted signal stops the call', async () => {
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

test('listAll asks for one page at a time, only when the loop asks, and stops at a cursor that does not move', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 200,
        body: page(['a', 'b'], 'same'),
    }))
    const client = createClient({ token: 't', baseUrl: url })
    const iterator = client.strategies.listAll()

    assert.equal(seen.length, 0, 'nothing is asked before the loop starts')
    await iterator.next()
    await iterator.next()
    assert.equal(seen.length, 1, 'the second item came from the first page')
    await iterator.next()
    assert.equal(seen.length, 2)

    const ids: string[] = []

    for await (const strategy of client.strategies.listAll()) {
        ids.push(strategy.id)
    }

    // page 1 has cursor 'same' (new), page 2 answers 'same' again: the walk ends instead of asking for ever
    assert.deepEqual(ids, ['a', 'b', 'a', 'b'])
    assert.equal(seen.length, 4)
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
            error instanceof ApiError && error.code === 'unexpected_response',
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

test('onResponse reports the answer of a call, with the replay and request id', async () => {
    const { server, url } = await serve(
        (): Reply => ({
            status: 200,
            headers: {
                'Idempotent-Replayed': 'true',
                'X-Request-Id': 'req-9',
            },
            body: page([], null),
        }),
    )
    const infos: unknown[] = []
    const call: unknown[] = []
    const client = createClient({
        token: 't',
        baseUrl: url,
        onResponse: info => infos.push(info),
    })

    await client.strategies.list({}, { onResponse: info => call.push(info) })

    assert.equal(infos.length, 1)
    assert.equal(call.length, 1)
    assert.deepEqual(
        [
            (infos[0] as { replayed: boolean }).replayed,
            (infos[0] as { requestId: string }).requestId,
        ],
        [true, 'req-9'],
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
        }).strategies.get({ id }),
        (error: unknown) =>
            error instanceof ServerError &&
            error.message === 'Internal server error' &&
            error.requestId === 'req-5',
    )
    server.close()
})

test('TRADERSPOST_BASE_URL and TRADERSPOST_GATEWAY_URL are never read: only the options say where the client goes', async () => {
    const stray = await serve(() => ({ status: 200, body: page([], null) }))
    const real = await serve(() => ({ status: 200, body: page([], null) }))
    const before = {
        base: process.env.TRADERSPOST_BASE_URL,
        gateway: process.env.TRADERSPOST_GATEWAY_URL,
    }

    try {
        process.env.TRADERSPOST_BASE_URL = stray.url
        process.env.TRADERSPOST_GATEWAY_URL = 'wss://env.example:1'

        await createClient({ token: 't', baseUrl: real.url }).strategies.list()
        assert.equal(real.seen.length, 1)
        assert.equal(stray.seen.length, 0)

        // Without the option the client goes to production, never to the variable.
        let target = ''
        const fake = (async (input: unknown) => {
            target = String(input)

            return new Response(JSON.stringify(page([], null)), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            })
        }) as unknown as typeof fetch

        await createClient({ token: 't', fetch: fake }).strategies.list()
        assert.match(target, /^https:\/\/api\.traderspost\.io\//)
    } finally {
        if (before.base === undefined) delete process.env.TRADERSPOST_BASE_URL
        else process.env.TRADERSPOST_BASE_URL = before.base
        if (before.gateway === undefined)
            delete process.env.TRADERSPOST_GATEWAY_URL
        else process.env.TRADERSPOST_GATEWAY_URL = before.gateway
    }

    stray.server.close()
    real.server.close()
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

test('an order write is sent once, after a 429 and after a 503 with Retry-After alike; only a 429 is advised repeatable', async () => {
    const answers: [number, boolean][] = [
        [429, true],
        [503, false],
    ]

    for (const [status, advised] of answers) {
        const { server, url, seen } = await serve(() => ({
            status,
            headers: { 'Retry-After': '0' },
            body: problem(status, 'x', 'no'),
        }))
        const client = createClient({ token: 't', baseUrl: url })

        await assert.rejects(
            client.orders.create({ id, body: order }),
            (error: unknown) =>
                error instanceof TradersPostError &&
                error.retryable === advised,
        )
        assert.equal(seen.length, 1)
        server.close()
    }
})

/** A server that sends the headers and a part of the body, then goes quiet. */
async function stall(): Promise<{
    server: Server
    url: string
    requests: () => number
}> {
    let requests = 0
    const server = createServer((_request, response) => {
        requests++
        response.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': '1000',
        })
        response.write('{"data":[')
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address !== null && typeof address === 'object')

    return {
        server,
        url: `http://127.0.0.1:${address.port}`,
        requests: () => requests,
    }
}

test('a body that stalls after the headers is cut by the timeout, for a read and for a write', async () => {
    const { server, url, requests } = await stall()
    const started = Date.now()

    await assert.rejects(
        createClient({
            token: 't',
            baseUrl: url,
            timeout: 100,
        }).strategies.list({}),
        (error: unknown) => error instanceof APITimeoutError && error.retryable,
    )
    assert.ok(Date.now() - started < 1500)

    await assert.rejects(
        createClient({ token: 't', baseUrl: url, timeout: 100 }).orders.create({
            id,
            body: order,
        }),
        (error: unknown) =>
            error instanceof APITimeoutError && error.retryable === false,
    )
    assert.equal(requests(), 2)
    server.closeAllConnections()
    server.close()
})

test('a body that stalls after the headers is cut by the timeout once, for a read too', async () => {
    const { server, url, requests } = await stall()

    await assert.rejects(
        createClient({ token: 't', baseUrl: url, timeout: 50 }).strategies.list(
            {},
        ),
        APITimeoutError,
    )
    assert.equal(requests(), 1)
    server.closeAllConnections()
    server.close()
})

test('the signal of the caller cancels the call while the body is being read', async () => {
    const { server, url, requests } = await stall()
    const started = Date.now()

    await assert.rejects(
        createClient({ token: 't', baseUrl: url }).strategies.list(
            {},
            { signal: AbortSignal.timeout(100) },
        ),
        (error: unknown) => {
            assert.ok(!(error instanceof TradersPostError))
            assert.equal((error as Error).name, 'TimeoutError')

            return true
        },
    )
    assert.ok(Date.now() - started < 1500)
    assert.equal(requests(), 1)
    server.closeAllConnections()
    server.close()
})

test('retryable is true only where repeating the same call is safe', async () => {
    const answers: [number, Record<string, string>, boolean, boolean][] = [
        // status, headers, read, write
        [429, {}, true, true],
        [502, {}, true, false],
        [503, {}, true, false],
        [504, {}, true, false],
        [503, { 'Retry-After': '1' }, true, true],
        [404, {}, false, false],
    ]

    for (const [status, headers, read, write] of answers) {
        const { server, url } = await serve(() => ({
            status,
            headers,
            body: problem(status, 'x', 'x'),
        }))
        const client = createClient({ token: 't', baseUrl: url })

        await assert.rejects(
            client.strategies.get({ id }),
            (error: unknown) =>
                error instanceof TradersPostError && error.retryable === read,
            `read ${status}`,
        )
        await assert.rejects(
            client.strategies.enable({ id }),
            (error: unknown) =>
                error instanceof TradersPostError && error.retryable === write,
            `write ${status}`,
        )
        // An order write is repeated after a 429 only, never after a 503, even with Retry-After.
        await assert.rejects(
            client.orders.create({ id, body: order }),
            (error: unknown) =>
                error instanceof TradersPostError &&
                error.retryable === (status === 429),
            `order ${status}`,
        )
        server.close()
    }
})

test('retryable of a connection failure: a read yes, a write only if the request was never sent', async () => {
    for (const [code, expected] of [
        ['ECONNREFUSED', true],
        ['ECONNRESET', false],
    ] as const) {
        const failing = (async () => {
            throw new TypeError('fetch failed', {
                cause: Object.assign(new Error(code), { code }),
            })
        }) as unknown as typeof fetch
        const client = createClient({
            token: 't',
            baseUrl: 'http://127.0.0.1:1',
            fetch: failing,
        })

        await assert.rejects(
            client.strategies.get({ id }),
            (error: unknown) =>
                error instanceof APIConnectionError && error.retryable,
        )
        await assert.rejects(
            client.strategies.enable({ id }),
            (error: unknown) =>
                error instanceof APIConnectionError &&
                error.retryable === expected,
            code,
        )
    }
})

// --------------------------------------------------------------------------------------------------- 1.0 design: errors

test('every status has its class under ApiError; a status without one is an ApiError itself; no answer and local mistakes are outside it', async () => {
    const kinds: [number, unknown][] = [
        [400, BadRequestError],
        [401, AuthenticationError],
        [402, PaymentRequiredError],
        [403, PermissionDeniedError],
        [404, NotFoundError],
        [405, ApiError],
        [409, ConflictError],
        [410, ApiError],
        [422, ValidationError],
        [429, RateLimitError],
        [500, ServerError],
        [503, ServerError],
    ]

    for (const [status, kind] of kinds) {
        const { server, url } = await serve(() => ({
            status,
            body: {
                ...problem(status, 'x', 'no'),
                required_scopes: ['read:trading'],
            },
        }))

        await assert.rejects(
            createClient({ token: 't', baseUrl: url }).strategies.get({ id }),
            (error: unknown) => {
                assert.ok(error instanceof ApiError, String(status))
                assert.ok(error instanceof TradersPostError)
                assert.equal(error.constructor, kind, String(status))
                assert.equal(error.status, status)

                if (error instanceof PermissionDeniedError) {
                    assert.deepEqual(error.requiredScopes, ['read:trading'])
                }

                return true
            },
        )
        server.close()
    }

    const validation = new ValidationError('x', { status: 422 })
    assert.ok(validation instanceof ApiError)
    assert.ok(
        !(validation instanceof BadRequestError),
        '422 is a sibling of 400, not a kind of it',
    )
    assert.ok(!(new BadRequestError('x') instanceof ValidationError))

    for (const outside of [
        new APIConnectionError('x'),
        new APITimeoutError('x'),
        new ConfigurationError('x'),
        new InvalidArgumentError('x'),
    ]) {
        assert.ok(outside instanceof TradersPostError)
        assert.ok(!(outside instanceof ApiError))
    }

    assert.ok(!(new APITimeoutError('x') instanceof APIConnectionError))
})

test('retryable and outcomeUnknown, one matrix: answers of the API for a read, a write and an order write', async () => {
    const R = { 'Retry-After': '1' }
    // [status, headers, body flags, [read], [write], [order write]], each as [retryable, outcomeUnknown]
    const rows: [
        number,
        Record<string, string>,
        Record<string, unknown>,
        [boolean, boolean],
        [boolean, boolean],
        [boolean, boolean],
    ][] = [
        [429, {}, {}, [true, false], [true, false], [true, false]],
        [502, {}, {}, [true, false], [false, true], [false, true]],
        [504, {}, {}, [true, false], [false, true], [false, true]],
        [503, {}, {}, [true, false], [false, true], [false, true]],
        [503, R, {}, [true, false], [true, false], [false, true]],
        [
            503,
            R,
            { outcome_unknown: true },
            [true, false],
            [false, true],
            [false, true],
        ],
        // For a write the body is believed whatever the status says; a read is never of unknown outcome.
        [
            422,
            {},
            { outcome_unknown: true },
            [false, false],
            [false, true],
            [false, true],
        ],
        [
            429,
            {},
            { outcome_unknown: true },
            [true, false],
            [false, true],
            [false, true],
        ],
        [
            500,
            {},
            { outcome_unknown: true },
            [false, false],
            [false, true],
            [false, true],
        ],
        [
            503,
            { ...R, 'Idempotency-Key-Kept': 'true' },
            {},
            [true, false],
            [false, true],
            [false, true],
        ],
        [408, {}, {}, [false, false], [false, true], [false, true]],
        [400, {}, {}, [false, false], [false, false], [false, false]],
        [404, {}, {}, [false, false], [false, false], [false, false]],
        [409, {}, {}, [false, false], [false, false], [false, false]],
        [422, {}, {}, [false, false], [false, false], [false, false]],
        [500, {}, {}, [false, false], [false, false], [false, true]],
    ]

    for (const [status, headers, flags, read, write, orderWrite] of rows) {
        const { server, url } = await serve(() => ({
            status,
            headers,
            body: { ...problem(status, 'x', 'x'), ...flags },
        }))
        const client = createClient({ token: 't', baseUrl: url })
        const calls: [string, () => Promise<unknown>, [boolean, boolean]][] = [
            ['read', () => client.strategies.get({ id }), read],
            ['write', () => client.strategies.enable({ id }), write],
            [
                'order write',
                () => client.orders.create({ id, body: order }),
                orderWrite,
            ],
        ]

        for (const [name, call, expected] of calls) {
            await assert.rejects(call(), (error: unknown) => {
                assert.ok(error instanceof TradersPostError)
                assert.deepEqual(
                    [error.retryable, error.outcomeUnknown],
                    expected,
                    `${name} ${status} ${JSON.stringify(headers)} ${JSON.stringify(flags)}`,
                )
                assert.ok(!(error.retryable && error.outcomeUnknown))

                return true
            })
        }

        server.close()
    }
})

test('the six order and position writes are the calls at a broker, no other call is', async () => {
    // [name, at a broker, a write, the call]
    for (const [status, headers] of [
        [500, {}],
        [502, {}],
        [503, {}],
        [503, { 'Retry-After': '1' }],
        [504, {}],
        [408, {}],
    ] as [number, Record<string, string>][]) {
        const { server, url } = await serve(() => ({
            status,
            headers,
            body: problem(status, 'x', 'x'),
        }))
        const client = createClient({ token: 't', baseUrl: url })
        const calls: [string, boolean, boolean, () => Promise<unknown>][] = [
            [
                'order create',
                true,
                true,
                () => client.orders.create({ id, body: order }),
            ],
            [
                'order modify',
                true,
                true,
                () => client.orders.modify({ id, orderId: 'ord-1' }),
            ],
            [
                'order cancel',
                true,
                true,
                () => client.orders.cancel({ id, orderId: 'ord-1' }),
            ],
            [
                'cancel all orders',
                true,
                true,
                () => client.orders.cancelAll({ id }),
            ],
            [
                'position close',
                true,
                true,
                () => client.positions.close({ id, symbol: 'AAPL' }),
            ],
            [
                'close all positions',
                true,
                true,
                () => client.positions.closeAll({ id }),
            ],
            [
                'another write',
                false,
                true,
                () => client.strategies.enable({ id }),
            ],
            [
                'order read',
                false,
                false,
                () => client.orders.get({ id, orderId: 'ord-1' }),
            ],
            ['orders list', false, false, () => client.orders.list({ id })],
            [
                'positions read',
                false,
                false,
                () => client.positions.get({ id, symbol: 'AAPL' }),
            ],
        ]

        for (const [name, atBroker, write, call] of calls) {
            await assert.rejects(call(), (error: unknown) => {
                assert.ok(error instanceof TradersPostError)

                const label = `${name} ${status} ${JSON.stringify(headers)}`

                if (atBroker) {
                    assert.deepEqual(
                        [error.retryable, error.outcomeUnknown],
                        [false, true],
                        label,
                    )
                } else if (!write) {
                    assert.equal(error.outcomeUnknown, false, label)
                } else if (status === 500) {
                    assert.equal(error.outcomeUnknown, false, label)
                } else if (status === 503 && Object.keys(headers).length > 0) {
                    assert.deepEqual(
                        [error.retryable, error.outcomeUnknown],
                        [true, false],
                        label,
                    )
                }

                return true
            })
        }

        server.close()
    }
})

test('retryable and outcomeUnknown of a failure without an answer: a connection that failed before the request was sent, a reset, a timeout, a stalled body', async () => {
    for (const [code, writeExpected] of [
        ['ECONNREFUSED', [true, false]],
        ['ENOTFOUND', [true, false]],
        ['ECONNRESET', [false, true]],
    ] as const) {
        const failing = (async () => {
            throw new TypeError('fetch failed', {
                cause: Object.assign(new Error(code), { code }),
            })
        }) as unknown as typeof fetch
        const client = createClient({
            token: 't',
            baseUrl: 'http://127.0.0.1:1',
            fetch: failing,
        })

        await assert.rejects(
            client.strategies.get({ id }),
            (error: unknown) => {
                assert.ok(error instanceof APIConnectionError)
                assert.deepEqual(
                    [error.retryable, error.outcomeUnknown],
                    [true, false],
                )

                return true
            },
        )
        await assert.rejects(
            client.strategies.enable({ id }),
            (error: unknown) => {
                assert.ok(error instanceof APIConnectionError)
                assert.deepEqual(
                    [error.retryable, error.outcomeUnknown],
                    writeExpected,
                    code,
                )

                return true
            },
        )
    }

    const silent = createServer(() => undefined)
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve))
    const silentAddress = silent.address()
    assert(silentAddress !== null && typeof silentAddress === 'object')
    const stalled = await stall()

    for (const url of [`http://127.0.0.1:${silentAddress.port}`, stalled.url]) {
        const client = createClient({ token: 't', baseUrl: url, timeout: 50 })

        await assert.rejects(client.strategies.list({}), (error: unknown) => {
            assert.ok(error instanceof APITimeoutError)
            assert.deepEqual(
                [error.retryable, error.outcomeUnknown],
                [true, false],
            )

            return true
        })
        await assert.rejects(
            client.strategies.enable({ id }),
            (error: unknown) => {
                assert.ok(error instanceof APITimeoutError)
                assert.deepEqual(
                    [error.retryable, error.outcomeUnknown],
                    [false, true],
                )
                assert.match(error.idempotencyKey ?? '', /^[0-9a-f-]{36}$/)

                return true
            },
        )
    }

    silent.closeAllConnections()
    silent.close()
    stalled.server.closeAllConnections()
    stalled.server.close()
})

// ------------------------------------------------------------------------------------------- 1.0 design: per-call options

test('per-call options: a short timeout beats the client default, headers reach the server but never replace the protected ones, idempotencyKey replaces the key of a write', async () => {
    const slowServer = createServer(() => undefined)
    await new Promise<void>(resolve =>
        slowServer.listen(0, '127.0.0.1', resolve),
    )
    const address = slowServer.address()
    assert(address !== null && typeof address === 'object')

    await assert.rejects(
        createClient({
            token: 't',
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeout: 30_000,
        }).strategies.get({ id }, { timeout: 50 }),
        APITimeoutError,
    )
    slowServer.closeAllConnections()
    slowServer.close()

    const seenHeaders: Record<string, string | string[] | undefined>[] = []
    const { server, url } = await serve(request => {
        seenHeaders.push(request.headers)

        return { status: 200, body: page([], null) }
    })
    const client = createClient({ token: 't', baseUrl: url })

    await client.strategies
        .enable(
            { id, idempotencyKey: 'from-request' },
            {
                headers: { 'X-Trace-Id': 'trace-1' },
                idempotencyKey: 'from-options',
            },
        )
        .catch(() => undefined)
    await client.strategies.list({}, { headers: { 'X-Trace-Id': 't2' } })

    assert.equal(seenHeaders[0]!['x-trace-id'], 'trace-1')
    assert.equal(seenHeaders[0]!.authorization, 'Bearer t')
    assert.equal(seenHeaders[0]!['idempotency-key'], 'from-options')
    assert.match(
        String(seenHeaders[0]!['user-agent']),
        /^traderspost-typescript\//,
    )
    assert.equal(seenHeaders[1]!['x-trace-id'], 't2')
    assert.equal(seenHeaders[1]!['idempotency-key'], undefined)
    server.close()
})

test('a header the SDK owns in the headers of a call is refused with an InvalidArgumentError before anything is sent, in any case, on every kind of call', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 200,
        body: page([], null),
    }))
    const client = createClient({ token: 't', baseUrl: url })

    for (const name of [
        'Authorization',
        'authorization',
        'Content-Type',
        'ACCEPT',
        'User-Agent',
        'Idempotency-Key',
    ]) {
        const options = { headers: { [name]: 'x' } }

        for (const call of [
            () => client.strategies.list({}, options),
            () => client.strategies.enable({ id }, options),
            () => client.strategies.previewEnable({ id }, options),
            () => client.orders.create({ id, body: order }, options),
            async () => {
                for await (const _ of client.strategies.listAll({}, options)) {
                    // never reached
                }
            },
        ]) {
            await assert.rejects(call(), InvalidArgumentError, name)
        }
    }

    assert.equal(seen.length, 0, 'nothing was sent')
    server.close()
})

test('an idempotency key on a read or on a preview is refused with an InvalidArgumentError before anything is sent, and a preview sends no key', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 200,
        body: { dry_run: true, result: null, preview: {} },
    }))
    const client = createClient({ token: 't', baseUrl: url })
    // What a JavaScript caller, or a cast, can still send: the types of a read and of a preview have no such option.
    const loose = client as unknown as Record<
        string,
        Record<string, (...args: unknown[]) => Promise<unknown>>
    >

    await assert.rejects(
        loose.strategies!.get!({ id }, { idempotencyKey: 'k' }),
        InvalidArgumentError,
    )
    await assert.rejects(
        loose.strategies!.list!({}, { idempotencyKey: 'k' }),
        InvalidArgumentError,
    )
    await assert.rejects(
        (
            loose.strategies!.listAll!(
                {},
                { idempotencyKey: 'k' },
            ) as unknown as AsyncGenerator
        ).next(),
        InvalidArgumentError,
    )
    await assert.rejects(
        loose.strategies!.previewEnable!({ id }, { idempotencyKey: 'k' }),
        InvalidArgumentError,
    )
    await assert.rejects(
        loose.strategies!.previewEnable!({ id, idempotencyKey: 'k' }),
        InvalidArgumentError,
    )
    await assert.rejects(
        loose.orders!.previewCreate!(
            { id, body: order },
            { idempotencyKey: 'k' },
        ),
        InvalidArgumentError,
    )
    assert.equal(seen.length, 0, 'nothing was sent')

    await client.strategies.previewEnable({ id }).catch(() => undefined)
    await client.orders
        .previewCreate({ id, body: order })
        .catch(() => undefined)
    assert.deepEqual(
        seen.map(request => request.key),
        [undefined, undefined],
        'a preview carries no idempotency key',
    )
    server.close()
})

// ------------------------------------------------------- 1.0 design: unknown enum values, and the id of a model goes back

test('an enum value the SDK does not know decodes with its raw value and goes back unchanged; the id of a model goes back as a parameter', async () => {
    const bodies: string[] = []
    const urls: string[] = []
    const server = createServer((request, response) => {
        let body = ''

        request.on('data', chunk => (body += chunk))
        request.on('end', () => {
            urls.push(request.url ?? '')
            bodies.push(body)
            response.writeHead(200, { 'Content-Type': 'application/json' })
            response.end(
                JSON.stringify({
                    id: 'broker-order/42',
                    symbol: 'AAPL',
                    side: 'short_sell_new',
                    type: 'iceberg',
                    status: 'novel_status',
                    legs: [],
                }),
            )
        })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address !== null && typeof address === 'object')
    const client = createClient({
        token: 't',
        baseUrl: `http://127.0.0.1:${address.port}`,
    })

    const fetched = await client.orders.get({ id, orderId: 'seed' })

    assert.equal(fetched.side, 'short_sell_new')
    assert.equal(fetched.type, 'iceberg')
    assert.equal(fetched.status, 'novel_status')

    // the id of the model, whatever it looks like, is a valid parameter and is encoded
    await client.orders.get({ id, orderId: fetched.id as string })
    assert.match(urls[1] ?? '', /broker-order%2F42/)

    // the raw value goes back as it came
    // (the mock answers a read shape, so the write's answer is refused; what was sent is what counts)
    await client.orders
        .create({
            id,
            body: { ...order, side: fetched.side, orderType: fetched.type },
        })
        .catch(() => undefined)
    const sent = JSON.parse(bodies[2] ?? '{}') as Record<string, unknown>

    assert.equal(sent.side, 'short_sell_new')
    assert.equal(sent.order_type, 'iceberg')
    server.close()
})

// ------------------------------------------------------------------------------------ another environment: the opt-in helper

test('TradersPostClient.fromEnv reads the three variables when it is called, an option wins, an empty variable is unset, and createClient still ignores them', async () => {
    const stray = await serve(() => ({ status: 200, body: page([], null) }))
    const other = await serve(() => ({ status: 200, body: page([], null) }))
    const names = [
        'TRADERSPOST_TOKEN',
        'TRADERSPOST_BASE_URL',
        'TRADERSPOST_GATEWAY_URL',
    ] as const
    const before = names.map(name => process.env[name])

    try {
        process.env.TRADERSPOST_TOKEN = 'env-token'
        process.env.TRADERSPOST_BASE_URL = stray.url
        process.env.TRADERSPOST_GATEWAY_URL = 'wss://gateway.example:9'

        // the helper honours them
        await TradersPostClient.fromEnv().strategies.list()
        assert.equal(stray.seen.length, 1)
        assert.equal(stray.seen[0]!.authorization, 'Bearer env-token')

        // an option wins over its variable
        await TradersPostClient.fromEnv({
            baseUrl: other.url,
            token: 'mine',
        }).strategies.list()
        assert.equal(other.seen.length, 1)
        assert.equal(other.seen[0]!.authorization, 'Bearer mine')
        assert.equal(stray.seen.length, 1)

        // an empty variable is unset: production, not the empty string
        process.env.TRADERSPOST_BASE_URL = ''
        let target = ''
        const fake = (async (input: unknown) => {
            target = String(input)

            return new Response(JSON.stringify(page([], null)), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            })
        }) as unknown as typeof fetch

        await TradersPostClient.fromEnv({ fetch: fake }).strategies.list()
        assert.match(target, /^https:\/\/api\.traderspost\.io\//)

        // the plain constructor ignores the URL variables
        process.env.TRADERSPOST_BASE_URL = stray.url
        await createClient({ fetch: fake }).strategies.list()
        assert.match(target, /^https:\/\/api\.traderspost\.io\//)
        assert.equal(stray.seen.length, 1)

        // no token anywhere is the same configuration error as ever
        delete process.env.TRADERSPOST_TOKEN
        assert.throws(() => TradersPostClient.fromEnv(), ConfigurationError)
    } finally {
        names.forEach((name, index) => {
            const value = before[index]

            if (value === undefined) delete process.env[name]
            else process.env[name] = value
        })
    }

    stray.server.close()
    other.server.close()
})

test('a write the caller aborts after it was sent raises an SDK error with its key and an unknown outcome', async () => {
    const controller = new AbortController()
    const server = createServer(() => controller.abort())
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address !== null && typeof address === 'object')
    const client = createClient({
        token: 't',
        baseUrl: `http://127.0.0.1:${address.port}`,
    })

    await assert.rejects(
        client.orders.create(
            { id, body: order },
            { signal: controller.signal, idempotencyKey: 'abort-key' },
        ),
        (error: unknown) => {
            assert.ok(error instanceof APIConnectionError)
            assert.equal(error.idempotencyKey, 'abort-key')
            assert.equal(error.outcomeUnknown, true)
            assert.equal(error.retryable, false)
            assert.equal((error.cause as Error).name, 'AbortError')

            return true
        },
    )
    server.closeAllConnections()
    server.close()
})

test('a write aborted before it was sent is left as the abort it is', async () => {
    const client = createClient({ token: 't' })

    await assert.rejects(
        client.orders.create(
            { id, body: order },
            { signal: AbortSignal.abort() },
        ),
        { name: 'AbortError' },
    )
})

test('an answer to a write that cannot be read raises an SDK error with its key and an unknown outcome', async () => {
    for (const answer of [
        '<html>Bad gateway</html>',
        '{"dry_run": false, "result":',
        'null',
        '{"dry_run": true}',
    ]) {
        const client = createClient({
            token: 't',
            fetch: (async () =>
                new Response(answer, {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                })) as unknown as typeof fetch,
        })

        await assert.rejects(
            client.orders.create(
                { id, body: order },
                { idempotencyKey: 'read-key' },
            ),
            (error: unknown) => {
                assert.ok(error instanceof ApiError, answer)
                assert.equal(error.code, 'unexpected_response')
                assert.equal(error.status, 200)
                assert.equal(error.idempotencyKey, 'read-key')
                assert.equal(error.outcomeUnknown, true)

                return true
            },
        )
        if (answer === '{"dry_run": true}') {
            continue
        }

        await assert.rejects(
            client.orders.previewCreate({ id, body: order }),
            (error: unknown) =>
                error instanceof ApiError && !error.outcomeUnknown,
        )
    }
})

test('a preview is never outcome unknown, whatever the status or the body says', async () => {
    for (const status of [422, 500, 503]) {
        const { server, url } = await serve(() => ({
            status,
            body: { ...problem(status, 'x', 'x'), outcome_unknown: true },
        }))
        const client = createClient({ token: 't', baseUrl: url })

        for (const call of [
            () => client.orders.previewCreate({ id, body: order }),
            () => client.strategies.previewEnable({ id }),
        ]) {
            await assert.rejects(call(), (error: unknown) => {
                assert.ok(error instanceof ApiError)
                assert.equal(error.outcomeUnknown, false, String(status))

                return true
            })
        }

        server.close()
    }
})

test('a preview that timed out is not outcome unknown either', async () => {
    const client = createClient({
        token: 't',
        timeout: 5,
        fetch: (_url, init) =>
            new Promise((_resolve, reject) =>
                init?.signal?.addEventListener('abort', () =>
                    reject(new Error('aborted')),
                ),
            ),
    })

    await assert.rejects(
        client.orders.previewCreate({ id, body: order }),
        (error: unknown) => {
            assert.ok(error instanceof APITimeoutError)
            assert.equal(error.outcomeUnknown, false)

            return true
        },
    )
})

test('a tokenProvider is called before every request, and what it returns is not kept', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 200,
        body: page([], null),
    }))
    let calls = 0
    const client = createClient({
        baseUrl: url,
        tokenProvider: async () => `token-${++calls}`,
    })

    await client.strategies.list()
    await client.strategies.list()
    server.close()

    assert.deepEqual(
        seen.map(request => request.authorization),
        ['Bearer token-1', 'Bearer token-2'],
    )
})

test('a token and a tokenProvider, or neither, is a ConfigurationError', () => {
    assert.throws(
        () => createClient({ token: 't', tokenProvider: () => 't' }),
        ConfigurationError,
    )

    const saved = process.env.TRADERSPOST_TOKEN
    process.env.TRADERSPOST_TOKEN = 'from-env'

    try {
        // The variable is only the default of `token`: it does not collide with a provider.
        assert.ok(createClient({ tokenProvider: () => 't' }))
        assert.ok(TradersPostClient.fromEnv({ tokenProvider: () => 't' }))
    } finally {
        if (saved === undefined) delete process.env.TRADERSPOST_TOKEN
        else process.env.TRADERSPOST_TOKEN = saved
    }
})

test('a tokenProvider that fails or returns nothing fails the call before it is sent, and nothing is unknown', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 200,
        body: page([], null),
    }))
    const boom = new Error('refresh refused')

    for (const [tokenProvider, cause] of [
        [
            () => {
                throw boom
            },
            boom,
        ],
        [() => Promise.reject(boom), boom],
        [() => '', undefined],
        [() => 'secret-token\nwith a break', undefined],
    ] as [() => string, Error | undefined][]) {
        const client = createClient({ baseUrl: url, tokenProvider })

        await assert.rejects(
            client.orders.create({ id, body: order }),
            (error: unknown) => {
                assert.ok(error instanceof ConfigurationError)
                assert.equal(error.cause, cause)
                assert.equal(error.outcomeUnknown, false)
                assert.doesNotMatch(error.message, /secret-token/)

                return true
            },
        )
    }

    server.close()
    assert.equal(seen.length, 0)
})

test('an aborted call does not wait for a provider that never answers', async () => {
    const client = createClient({
        tokenProvider: () => new Promise<string>(() => undefined),
    })
    const controller = new AbortController()
    const call = client.strategies.list({}, { signal: controller.signal })

    controller.abort(new Error('stop'))

    await assert.rejects(call, /stop/)
})

test('printing the client never shows the token', () => {
    const client = createClient({ token: 'secret-token' })

    assert.doesNotMatch(inspect(client, { depth: 20 }), /secret-token/)
    assert.doesNotMatch(JSON.stringify(client), /secret-token/)
    assert.throws(
        () => createClient({ token: 'secret\ntoken' }),
        (error: Error) =>
            error instanceof ConfigurationError &&
            !error.message.includes('secret'),
    )
})

test('an order member set to null is sent like one left out; a strategy setting keeps its null', async () => {
    const bodies: string[] = []
    const client = createClient({
        token: 't',
        fetch: async (_url, init) => {
            bodies.push(String(init?.body))

            return new Response('{}', { status: 500 })
        },
    })

    for (const body of [order, { ...order, stopPrice: null }]) {
        await assert.rejects(
            client.orders.create({ id, body: body as typeof order }),
        )
    }

    await assert.rejects(
        client.strategies.update({ id, body: { entryCancelAfter: null } }),
    )

    assert.equal(bodies[0], bodies[1])
    assert.doesNotMatch(bodies[1]!, /null/)
    assert.equal(bodies[2], '{"entry_cancel_after":null}')
})

test('a provider token with a control character is refused with nothing sent', async () => {
    for (const bad of [
        'secret\ttoken',
        'secret\u0001token',
        'secret\u007ftoken',
    ]) {
        let posts = 0
        const client = createClient({
            baseUrl: 'http://127.0.0.1:9',
            tokenProvider: () => bad,
            fetch: async () => {
                posts++

                return new Response('{}')
            },
        })

        await assert.rejects(client.account.get(), ConfigurationError)
        assert.equal(posts, 0, JSON.stringify(bad))
    }
})

test('a TLS error that can come after the request was sent is not a failure before sending', async () => {
    for (const code of [
        'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC',
        'ERR_SSL_BAD_RECORD_TYPE',
    ]) {
        const failing = (async () => {
            throw new TypeError('fetch failed', {
                cause: Object.assign(new Error(code), { code }),
            })
        }) as unknown as typeof fetch
        const client = createClient({ token: 't', fetch: failing })

        await assert.rejects(client.strategies.enable({ id }), {
            retryable: false,
            outcomeUnknown: true,
        })
    }
})

test('a 2xx to a write or a preview without its result is an error, never a result of nothing', async () => {
    const { server, url } = await serve(request => ({
        status: 200,
        body: {
            dry_run: request.url?.includes('dry_run=true') === true,
            result: null,
            preview: null,
        },
    }))
    const client = createClient({ token: 't', baseUrl: url })

    await assert.rejects(client.orders.cancelAll({ id }), {
        code: 'unexpected_response',
        outcomeUnknown: true,
    })
    await assert.rejects(client.orders.previewCancelAll({ id }), {
        code: 'unexpected_response',
        outcomeUnknown: false,
    })
    server.close()
})

test('no error repeats a token that starts with a line break', async () => {
    const { server, url, seen } = await serve(() => ({ status: 200, body: {} }))

    for (const options of [
        { token: '\ntp_secret' },
        { tokenProvider: () => '\ntp_secret' },
    ]) {
        try {
            await createClient({ ...options, baseUrl: url }).account.get()
            assert.fail('the call must be refused')
        } catch (error) {
            assert.ok(error instanceof ConfigurationError, String(error))
            assert.doesNotMatch(inspect(error, { depth: 9 }), /tp_secret/)
        }
    }

    assert.equal(seen.length, 0)
    server.close()
})

test('an empty id is refused before anything is sent: it would call another route', async () => {
    const { server, url, seen } = await serve(() => ({ status: 200, body: {} }))
    const client = createClient({ token: 't', baseUrl: url })

    await assert.rejects(
        client.orders.cancel({ id, orderId: '' }),
        InvalidArgumentError,
    )
    assert.equal(seen.length, 0)
    server.close()
})
