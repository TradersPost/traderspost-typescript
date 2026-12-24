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
    OAuth,
    parseCallback,
    type ClientOptions,
} from '../src'
import { readFileSync } from 'node:fs'
import { inspect } from 'node:util'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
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

test('a success cut off before its end says that no whole answer arrived, not that the API was unreachable', async () => {
    const server = createServer((_request, response) => {
        response.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': '100',
        })
        response.write('{"id":', () => response.socket?.destroy())
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const client = createClient({
        token: 't',
        baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    })

    try {
        await assert.rejects(
            client.account.get(),
            (error: unknown) =>
                error instanceof APIConnectionError &&
                error.message.startsWith(
                    'No whole answer arrived from the TradersPost API (it may have begun): ',
                ),
        )
    } finally {
        server.closeAllConnections()
        server.close()
    }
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

test('a member of an error answer that has another type than the API gives it costs only that member', async t => {
    const odd = [5, true, null, 'x', [1, 'a', null], [[1]], { a: 1 }]
    let status = 0
    let body: unknown
    const { server, url } = await serve(() => ({ status, body }))
    t.after(() => server.close())
    const client = createClient({ token: 't', baseUrl: url })
    const writes = [
        () => client.orders.create({ id, body: order, idempotencyKey: 'k' }),
        () => client.orders.cancel({ id, orderId: id, idempotencyKey: 'k' }),
    ]
    const failure = async (write: () => Promise<unknown>) => {
        const error = await write().catch((raised: unknown) => raised)

        assert.ok(error instanceof ApiError, `${status} ${String(error)}`)
        assert.equal(error.status, status)
        assert.equal(error.idempotencyKey, 'k')
        assert.equal(error.retryable, false)
        assert.equal(typeof error.message, 'string')
        JSON.stringify(error)

        return error
    }

    for (status of [502, 500, 409, 403, 422]) {
        const whole = {
            ...problem(status, 'some_code', 'the detail'),
            outcome_unknown: true,
        }

        for (const write of writes) {
            for (const value of odd) {
                for (const name of ['errors', 'required_scopes', 'title']) {
                    body = { ...whole, [name]: value }
                    const error = await failure(write)

                    assert.equal(error.code, 'some_code')
                    assert.equal(error.message, 'the detail')
                    assert.equal(error.requestId, 'req-1')
                    assert.equal(error.outcomeUnknown, true)

                    if (error instanceof ValidationError) {
                        assert.deepEqual(error.errors, [])
                    }
                }

                body = { ...whole, detail: value }
                assert.equal(
                    (await failure(write)).message,
                    value === 'x' ? 'x' : 'Problem',
                )

                const { outcome_unknown: _, ...silent } = whole
                body = { ...silent, code: value }
                const uncoded = await failure(write)

                assert.equal(uncoded.code, value === 'x' ? 'x' : undefined)
                assert.equal(uncoded.message, 'the detail')
                assert.equal(
                    uncoded.outcomeUnknown,
                    status >= 500 || (status === 409 && value !== 'x'),
                )

                body = value
                const bare = await failure(write)
                assert.equal(bare.problem, undefined)
                assert.equal(
                    bare.outcomeUnknown,
                    status >= 500 || status === 409,
                )
            }

            // Without `type` and `title` it is no problem document, but what can be read is kept.
            body = { code: 'some_code', detail: 'the detail', errors: 5 }
            const partial = await failure(write)
            assert.equal(partial.code, 'some_code')
            assert.equal(partial.message, 'the detail')
        }
    }

    status = 422
    body = {
        ...problem(422, 'validation_failed', 'no'),
        errors: [
            7,
            { field: [1], message: 'm' },
            { field: 'quantity', message: 'is required' },
        ],
    }
    const refused = await failure(writes[0]!)
    assert.ok(refused instanceof ValidationError)
    assert.deepEqual(refused.errors, [
        { field: 'quantity', message: 'is required' },
    ])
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

test('a write is sent once; a connection that failed before it was sent is advised repeatable, with the key', async t => {
    for (const [code, expected] of [
        ['ECONNREFUSED', true],
        ['ENOTFOUND', true],
        ['ECONNRESET', false],
    ] as const) {
        const keys: (string | null)[] = []
        const failing = (async (_input: unknown, init?: RequestInit) => {
            keys.push(new Headers(init?.headers).get('Idempotency-Key'))
            throw new TypeError('fetch failed', {
                cause: Object.assign(new Error(code), {
                    code,
                    syscall: 'connect',
                }),
            })
        }) as unknown as typeof fetch
        // One mock at a time: stacked ones would not be restored to the real fetch.
        t.mock.restoreAll()
        t.mock.method(globalThis, 'fetch', failing)
        const client = createClient({
            token: 't',
            baseUrl: 'http://127.0.0.1:1',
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

test('a write that timed out waiting for the answer is not sent again, and the error has its key', async t => {
    const server = createServer(() => undefined)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address !== null && typeof address === 'object')
    t.after(() => {
        server.closeAllConnections()
        server.close()
    })
    let requests = 0
    server.on('request', () => requests++)
    const client = createClient({
        token: 't',
        baseUrl: `http://127.0.0.1:${address.port}`,
        timeout: 300,
    })

    await assert.rejects(
        client.orders.create({ id, body: order }),
        (error: unknown) =>
            error instanceof APITimeoutError &&
            /^[0-9a-f-]{36}$/.test(error.idempotencyKey ?? ''),
    )
    assert.equal(requests, 1)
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

test('listAll answers a page without pagination with the error of the SDK', async () => {
    for (const pagination of [{}, { pagination: null }]) {
        const { server, url } = await serve(() => ({
            status: 200,
            body: { data: page(['a'], null).data, ...pagination },
        }))
        const client = createClient({ token: 't', baseUrl: url })
        const ids: string[] = []

        await assert.rejects(
            async () => {
                for await (const strategy of client.strategies.listAll()) {
                    ids.push(strategy.id)
                }
            },
            (error: unknown) =>
                error instanceof ApiError &&
                error.code === 'unexpected_response' &&
                error.status === 200,
        )
        assert.deepEqual(ids, ['a'])
        server.close()
    }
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

test('a body that stalls after the headers is cut by the timeout, for a read and for a write', async t => {
    const { server, url, requests } = await stall()
    const started = Date.now()
    // Also when an assertion fails: a server left open would keep the run from ending.
    t.after(() => {
        server.closeAllConnections()
        server.close()
    })

    await assert.rejects(
        createClient({
            token: 't',
            baseUrl: url,
            timeout: 300,
        }).strategies.list({}),
        (error: unknown) => error instanceof APITimeoutError && error.retryable,
    )
    assert.ok(Date.now() - started < 10_000)

    await assert.rejects(
        createClient({ token: 't', baseUrl: url, timeout: 300 }).orders.create({
            id,
            body: order,
        }),
        (error: unknown) =>
            error instanceof APITimeoutError && error.retryable === false,
    )
    assert.equal(requests(), 2)
})

test('a body that stalls after the headers is cut by the timeout once, for a read too', async t => {
    const { server, url, requests } = await stall()
    // Also when an assertion fails: a server left open would keep the run from ending.
    t.after(() => {
        server.closeAllConnections()
        server.close()
    })

    await assert.rejects(
        createClient({
            token: 't',
            baseUrl: url,
            timeout: 300,
        }).strategies.list({}),
        APITimeoutError,
    )
    assert.equal(requests(), 1)
})

test('the signal of the caller cancels the call while the body is being read', async t => {
    const { server, url, requests } = await stall()
    t.after(() => {
        server.closeAllConnections()
        server.close()
    })
    const started = Date.now()

    await assert.rejects(
        createClient({ token: 't', baseUrl: url }).strategies.list(
            {},
            { signal: AbortSignal.timeout(300) },
        ),
        (error: unknown) => {
            assert.ok(!(error instanceof TradersPostError))
            assert.equal((error as Error).name, 'TimeoutError')

            return true
        },
    )
    assert.ok(Date.now() - started < 10_000)
    assert.equal(requests(), 1)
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

test('retryable of a connection failure: a read yes, a write only if the request was never sent', async t => {
    for (const [code, expected] of [
        ['ECONNREFUSED', true],
        ['ECONNRESET', false],
    ] as const) {
        const failing = (async () => {
            throw new TypeError('fetch failed', {
                cause: Object.assign(new Error(code), {
                    code,
                    syscall: 'connect',
                }),
            })
        }) as unknown as typeof fetch
        // One mock at a time: stacked ones would not be restored to the real fetch.
        t.mock.restoreAll()
        t.mock.method(globalThis, 'fetch', failing)
        const client = createClient({
            token: 't',
            baseUrl: 'http://127.0.0.1:1',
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
        ...[307, 409, 422, 429, 500].map(
            status =>
                [
                    status,
                    { 'Idempotency-Key-Kept': 'true' },
                    {},
                    [status === 429, false],
                    [false, true],
                    [false, true],
                ] as (typeof rows)[number],
        ),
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

test('retryable and outcomeUnknown of a failure without an answer: a connection that failed before the request was sent, a reset, a timeout, a stalled body', async t => {
    for (const [code, writeExpected] of [
        ['ECONNREFUSED', [true, false]],
        ['ENOTFOUND', [true, false]],
        ['ECONNRESET', [false, true]],
    ] as const) {
        const failing = (async () => {
            throw new TypeError('fetch failed', {
                cause: Object.assign(new Error(code), {
                    code,
                    syscall: 'connect',
                }),
            })
        }) as unknown as typeof fetch
        // One mock at a time: stacked ones would not be restored to the real fetch.
        t.mock.restoreAll()
        t.mock.method(globalThis, 'fetch', failing)
        const client = createClient({
            token: 't',
            baseUrl: 'http://127.0.0.1:1',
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

    t.mock.restoreAll()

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

test('a read answered with JSON that is not an object raises, instead of returning it', async () => {
    for (const answer of ['null', '[]', '"ok"', '0', '', '<html>']) {
        const client = createClient({
            token: 't',
            fetch: (async () =>
                new Response(answer, {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                })) as unknown as typeof fetch,
        })

        for (const call of [
            () => client.account.get(),
            () => client.strategies.list(),
        ]) {
            await assert.rejects(call, (error: unknown) => {
                assert.ok(error instanceof ApiError, answer)
                assert.equal(error.code, 'unexpected_response')
                assert.equal(error.status, 200)
                assert.equal(error.outcomeUnknown, false)

                return true
            })
        }
    }
})

test('a streaming session answer over 1 MiB is not read to its end', async () => {
    let pulled = 0
    let cancelled = false
    const client = createClient({
        token: 't',
        fetch: (async () =>
            new Response(
                new ReadableStream({
                    pull(controller) {
                        controller.enqueue(new Uint8Array(1 << 19).fill(32))

                        if (++pulled === 8) {
                            controller.close()
                        }
                    },
                    cancel() {
                        cancelled = true
                    },
                }),
                {
                    status: 201,
                    headers: { 'Content-Type': 'application/json' },
                },
            )) as unknown as typeof fetch,
    })

    await assert.rejects(client.streaming.open(), (error: unknown) => {
        assert.ok(error instanceof ApiError)
        assert.equal(error.code, 'unexpected_response')
        assert.equal(error.status, 201)
        assert.match(error.message, /too large/)

        return true
    })
    assert.equal(cancelled, true)
    assert.ok(pulled < 8)
})

test('a timeout that is negative or not a number is refused, never taken as no limit', async () => {
    let sent = 0
    const fetch = (async () => {
        sent++

        return new Response('{}')
    }) as unknown as typeof globalThis.fetch

    for (const timeout of [-1, Number.NaN, -Infinity]) {
        assert.throws(
            () => createClient({ token: 't', timeout }),
            ConfigurationError,
            String(timeout),
        )
        await assert.rejects(
            createClient({ token: 't', fetch }).account.get({ timeout }),
            InvalidArgumentError,
            String(timeout),
        )
    }

    assert.equal(sent, 0)
})

test('a base URL without http or https and a host is refused when the client is made', () => {
    for (const baseUrl of [
        '',
        'api.traderspost.io',
        'localhost:8000',
        '//api.traderspost.io',
        'ftp://api.traderspost.io',
        'https://',
    ]) {
        assert.throws(
            () => createClient({ token: 't', baseUrl }),
            ConfigurationError,
            baseUrl,
        )
    }
})

test('an idempotency key that cannot be sent is an InvalidArgumentError, and nothing is sent', async () => {
    let sent = 0
    const client = createClient({
        token: 't',
        fetch: (async () => {
            sent++

            return new Response('{}')
        }) as unknown as typeof fetch,
    })

    for (const key of ['a\r\nb', 'key-\u{1F600}', 'caf\u00e9', 'a\tb']) {
        await assert.rejects(
            client.orders.create({ id, body: order }, { idempotencyKey: key }),
            InvalidArgumentError,
            key,
        )
        await assert.rejects(
            client.orders.create({ id, body: order, idempotencyKey: key }),
            InvalidArgumentError,
            key,
        )
    }

    assert.equal(sent, 0)
})

test('inspecting an answer shows neither a webhook address nor a streaming ticket, which stay readable', async () => {
    const endpoint = {
        url: 'wss://stream.example/market',
        ticket: 'secret-ticket',
        expires_at: '2026-01-02T15:05:05Z',
    }
    const webhook = { webhook_id: 'w1', url: 'https://hooks.example/secret' }
    const client = createClient({
        token: 't',
        fetch: (async (url: string) =>
            new Response(
                JSON.stringify(
                    url.includes('/streaming/')
                        ? {
                              subprotocol: 'traderspost.v1',
                              endpoints: {
                                  market: endpoint,
                                  trading: endpoint,
                              },
                              accounts: [],
                              limits: {},
                          }
                        : url.includes('rotate')
                          ? { dry_run: false, result: webhook, preview: null }
                          : webhook,
                ),
                { status: 200 },
            )) as unknown as typeof fetch,
    })

    const read = await client.strategies.getWebhook({ id })
    const rotated = await client.strategies.rotateWebhook({ id })
    const session = await client.streaming.open()

    assert.doesNotMatch(
        inspect([read, rotated, session], { depth: 9 }),
        /secret/,
    )
    assert.match(inspect(read), /w1/)
    assert.equal(read.url, webhook.url)
    assert.equal(rotated.url, webhook.url)
    assert.equal(session.endpoints.market?.ticket, 'secret-ticket')
    assert.equal(session.endpoints.trading?.ticket, 'secret-ticket')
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

test('a token or a userAgentSuffix that is not ASCII is a ConfigurationError, and a stream ends with it instead of retrying', async () => {
    const token = '\u201ctp_abc\u201d'
    assert.throws(() => createClient({ token }), ConfigurationError)
    assert.throws(
        () => createClient({ token: 't', userAgentSuffix: 'my\u200bapp/1.0' }),
        ConfigurationError,
    )

    // `trimEnd()` would hide these from the check, and `Headers` does not strip them.
    for (const trailing of ['tp_abc\ufeff', 'tp_abc\u2028']) {
        assert.throws(
            () => createClient({ token: trailing }),
            ConfigurationError,
        )
        await assert.rejects(
            createClient({ tokenProvider: () => trailing }).account.get(),
            ConfigurationError,
        )
    }

    // A trailing line break is stripped by `Headers`, so it stays usable.
    createClient({ token: 't\n', userAgentSuffix: 'my-app/1.0\n' })

    const client = createClient({ tokenProvider: () => token })
    await assert.rejects(client.account.get(), ConfigurationError)

    const stream = client.stream({
        subscriptions: [{ channels: ['quotes'], symbols: ['AAPL'] }],
    })
    const retried = new Promise(resolve =>
        stream.on('stream.reconnecting', () => resolve('retried')),
    )

    try {
        const ended = stream.start().catch((error: unknown) => error)
        assert.ok(
            (await Promise.race([ended, retried])) instanceof
                ConfigurationError,
        )
    } finally {
        await stream.close()
    }
})

test('a per-call header that cannot be sent is an InvalidArgumentError, with nothing sent', async () => {
    let sent = 0
    const client = createClient({
        token: 't',
        fetch: (async () => {
            sent++

            return new Response('{}', { status: 200 })
        }) as typeof fetch,
    })

    for (const headers of [
        { 'X-Trace': 'a\u201cb' },
        { 'X-Trace': 'a\nb' },
        { 'X-Trace': 'a\u0000b' },
        // `Headers` takes these, and Node's fetch then fails the request as if the connection had.
        { 'X-Trace': 'a\u0001b' },
        { 'X-Trace': 'a\u007fb' },
        // sent as Latin-1 bytes, which the server does not read back as the text given
        { 'X-Trace': 'caf\u00e9' },
        { 'X-Trace': 'a\tb' },
        { 'X Trace': 'a' },
    ] as Record<string, string>[]) {
        await assert.rejects(
            client.account.get({ headers }),
            InvalidArgumentError,
        )
    }

    assert.equal(sent, 0)

    // printable ASCII is sent, with whitespace at the ends that `Headers` strips
    await client.account.get({ headers: { 'X-Trace': '\ta b~\n' } })
    assert.equal(sent, 1)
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

test('an id of . or .. is refused before anything is sent: the URL parser would resolve it to another route', async () => {
    const { server, url, seen } = await serve(() => ({ status: 200, body: {} }))
    const client = createClient({ token: 't', baseUrl: url })

    for (const orderId of ['.', '..']) {
        await assert.rejects(
            client.orders.cancel({ id, orderId }),
            InvalidArgumentError,
        )
    }

    assert.equal(seen.length, 0)
    server.close()
})

test('a missing or null id or body is an InvalidArgumentError, from untyped code too, and nothing is sent', async () => {
    const { server, url, seen } = await serve(() => ({ status: 200, body: {} }))
    const client = createClient({ token: 't', baseUrl: url })
    const missing = undefined as unknown as string
    const nothing = null as unknown as string
    const calls = [
        () => client.orders.cancel({ id, orderId: missing }),
        () => client.orders.get({ id: nothing, orderId: 'o' }),
        () => client.orders.create({ id, body: undefined as never }),
        () => client.positions.previewCloseAll({ id: missing }),
        () => client.orders.listAll({ id: nothing }).next(),
    ]

    for (const call of calls) {
        await assert.rejects(call(), InvalidArgumentError)
    }

    assert.equal(seen.length, 0)
    server.close()
})

test('a timeout longer than a timer takes, Infinity included, waits for the answer instead of firing at once', async () => {
    const slow: typeof fetch = (_input, init) =>
        new Promise((resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
                reject(new Error('aborted')),
            )
            setTimeout(
                () =>
                    resolve(
                        new Response('{}', {
                            headers: { 'Content-Type': 'application/json' },
                        }),
                    ),
                5,
            )
        })

    for (const timeout of [Number.POSITIVE_INFINITY, 2 ** 40]) {
        await createClient({
            token: 't',
            fetch: slow,
            timeout,
        }).account.get()
    }
})

test('an empty idempotency key in the request is replaced by one of the SDK, so the write can be repeated', async () => {
    const { server, url, seen } = await serve(() => ({
        status: 500,
        body: problem(500, 'server_error', 'no'),
    }))
    const client = createClient({ token: 't', baseUrl: url })

    await assert.rejects(
        client.orders.create({ id, body: order, idempotencyKey: '' }),
        ServerError,
    )
    assert.match(seen[0]!.key ?? '', /^[0-9a-f-]{36}$/)
    server.close()
})

test('in a browser no User-Agent is set: the CORS answer of the API does not allow it', async () => {
    const sent: (string | null)[] = []
    const record: typeof fetch = async (_input, init) => {
        sent.push(new Headers(init?.headers).get('User-Agent'))

        return new Response('{}', {
            headers: { 'Content-Type': 'application/json' },
        })
    }
    const process = globalThis.process
    const global = globalThis as unknown as Record<string, unknown>
    const client = createClient({ token: 't', fetch: record })

    global['document'] = {}
    global['process'] = undefined

    try {
        await client.account.get()
    } finally {
        global['process'] = process
        delete global['document']
    }

    assert.deepEqual(sent, [null])
})

test('a successful answer that is not JSON is an ApiError, not a SyntaxError, and a write sent with a key is unknown', async () => {
    const page: typeof fetch = async () =>
        new Response('<html>sign in to the network</html>', {
            headers: { 'Content-Type': 'text/html' },
        })
    const client = createClient({ token: 't', fetch: page })
    const calls = [
        { call: () => client.account.get(), unknown: false },
        { call: () => client.strategies.listAll().next(), unknown: false },
        {
            call: () => client.orders.create({ id, body: order }),
            unknown: true,
        },
        {
            call: () => client.connectionAccounts.verify({ id }),
            unknown: false,
        },
    ]

    for (const { call, unknown } of calls) {
        await assert.rejects(call(), (error: unknown) => {
            assert.ok(error instanceof ApiError, String(error))
            assert.equal(error.code, 'unexpected_response')
            assert.equal(error.outcomeUnknown, unknown)

            return true
        })
    }
})

test('a redirect is not followed: the order, its key and the token are sent to the API only', async () => {
    const elsewhere = await serve(() => ({ status: 200, body: {} }))
    const api = await serve(() => ({
        status: 307,
        headers: { Location: `${elsewhere.url}/v1/elsewhere` },
        body: {},
    }))
    const client = createClient({ token: 't', baseUrl: api.url })
    const calls = [
        () => client.orders.create({ id, body: order }),
        () => client.strategies.get({ id }),
    ]

    for (const call of calls) {
        await assert.rejects(
            call(),
            (error: unknown) =>
                error instanceof ApiError &&
                error.status === 307 &&
                !error.retryable &&
                !error.outcomeUnknown,
        )
    }

    assert.equal(api.seen.length, calls.length)
    assert.equal(elsewhere.seen.length, 0)
    api.server.close()
    elsewhere.server.close()
})

test('a redirect a browser hides is an ApiError with the key of the write', async () => {
    const redirects: (RequestRedirect | undefined)[] = []
    const fake = (async (_input: unknown, init?: RequestInit) => {
        redirects.push(init?.redirect)

        return { type: 'opaqueredirect', status: 0 } as Response
    }) as typeof fetch

    await assert.rejects(
        createClient({ token: 't', fetch: fake }).orders.create({
            id,
            body: order,
        }),
        (error: unknown) =>
            error instanceof ApiError &&
            error.code === 'unexpected_redirect' &&
            error.idempotencyKey !== undefined &&
            !error.retryable,
    )
    assert.deepEqual(redirects, ['manual'])
})

test('an onResponse hook that throws after a write raises an error with the key and an unknown outcome', async () => {
    const boom = new Error('hook')
    const client = createClient({
        token: 't',
        fetch: (async () =>
            new Response('{}', { status: 200 })) as unknown as typeof fetch,
        onResponse: () => {
            throw boom
        },
    })

    const write = await client.orders
        .create({
            id,
            body: {
                symbol: 'AAPL',
                side: 'buy',
                orderType: 'market',
                quantity: '1',
            },
            idempotencyKey: 'k-1',
        })
        .catch((error: unknown) => error)
    assert.ok(write instanceof ApiError)
    assert.equal(write.idempotencyKey, 'k-1')
    assert.equal(write.outcomeUnknown, true)
    assert.equal(write.retryable, false)
    assert.equal(write.status, 200)
    assert.equal(write.cause, boom)

    // a read and a preview change nothing: what the hook threw comes out as it is
    assert.equal(
        await client.account.get().catch((error: unknown) => error),
        boom,
    )
    assert.equal(
        await client.orders
            .previewCreate({
                id,
                body: {
                    symbol: 'AAPL',
                    side: 'buy',
                    orderType: 'market',
                    quantity: '1',
                },
            })
            .catch((error: unknown) => error),
        boom,
    )
})

test('a throwing onResponse hook after a refused write keeps the code, problem, request id and verdict of the answer', async () => {
    const boom = new Error('hook')

    for (const [status, code, unknown, retryable] of [
        [422, 'validation_failed', false, false],
        [429, 'rate_limited', false, true],
        [502, 'bad_gateway', true, false],
    ] as const) {
        const client = createClient({
            token: 't',
            fetch: (async () =>
                new Response(JSON.stringify(problem(status, code, 'no')), {
                    status,
                    headers: {
                        'Content-Type': 'application/problem+json',
                        'X-Request-Id': 'req-1',
                        'Retry-After': '7',
                    },
                })) as unknown as typeof fetch,
            onResponse: () => {
                throw boom
            },
        })

        const error = await client.orders
            .create({
                id,
                body: {
                    symbol: 'AAPL',
                    side: 'buy',
                    orderType: 'market',
                    quantity: '1',
                },
                idempotencyKey: 'k-1',
            })
            .catch((caught: unknown) => caught)

        assert.ok(error instanceof ApiError)
        assert.equal(error.status, status)
        assert.equal(error.code, code)
        assert.equal(error.problem?.code, code)
        assert.equal(error.requestId, 'req-1')
        assert.equal(error.retryAfter, 7)
        assert.equal(error.idempotencyKey, 'k-1')
        assert.equal(error.outcomeUnknown, unknown, String(status))
        assert.equal(error.retryable, retryable, String(status))
        assert.equal(error.cause, boom)
    }
})

test('a base URL with user information and an unusable gatewayUrl are refused at construction, without repeating them', () => {
    for (const options of [
        { baseUrl: 'https://user:hunter2@api.example' },
        { baseUrl: 'https://hunter2@api.example' },
        { gatewayUrl: 'wss://user:hunter2@relay.example' },
        { gatewayUrl: 'ftp://relay.example/hunter2' },
        { gatewayUrl: 'hunter2 is not a url' },
        { gatewayUrl: '' },
    ]) {
        assert.throws(
            () => createClient({ token: 't', ...options }),
            (error: unknown) =>
                error instanceof ConfigurationError &&
                !error.message.includes('hunter2'),
            JSON.stringify(options),
        )
    }
})

test('a gzip body that fetch left compressed under "identity, gzip" is decompressed', async () => {
    for (const status of [200, 422]) {
        const server = createServer((_request, response) => {
            response.writeHead(status, {
                'Content-Type':
                    status === 200
                        ? 'application/json'
                        : 'application/problem+json',
                'Content-Encoding': 'identity, gzip',
            })
            response.end(
                gzipSync(
                    JSON.stringify(
                        status === 200
                            ? { id: 'a-1' }
                            : {
                                  type: 'about:blank',
                                  title: 'Refused',
                                  status: 422,
                                  code: 'refused',
                                  outcome_unknown: true,
                              },
                    ),
                ),
            )
        })
        await new Promise<void>(resolve =>
            server.listen(0, '127.0.0.1', resolve),
        )
        const client = createClient({
            token: 't',
            baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        })

        try {
            if (status === 200) {
                assert.equal((await client.account.get()).id, 'a-1')
            } else {
                await assert.rejects(
                    client.orders.create({
                        id,
                        body: {
                            symbol: 'AAPL',
                            side: 'buy',
                            orderType: 'market',
                            quantity: '1',
                        },
                    }),
                    (error: unknown) =>
                        error instanceof ApiError &&
                        error.code === 'refused' &&
                        error.outcomeUnknown,
                )
            }
        } finally {
            server.closeAllConnections()
            server.close()
        }
    }
})

test('a per-call idempotency key of only spaces counts as none, so no empty header is sent', async () => {
    const keys: (string | null)[] = []
    const client = createClient({
        token: 't',
        fetch: (async (_url: string, init: RequestInit) => {
            keys.push(new Headers(init.headers).get('Idempotency-Key'))

            return new Response('{"dry_run":false,"result":{}}')
        }) as unknown as typeof fetch,
    })

    await client.strategies
        .enable({ id, idempotencyKey: 'mine' }, { idempotencyKey: '   ' })
        .catch(() => undefined)
    await client.strategies
        .enable({ id }, { idempotencyKey: '   ' })
        .catch(() => undefined)

    assert.equal(keys[0], 'mine')
    assert.match(keys[1] ?? '', /^[0-9a-f-]{36}$/)
})

test('a token of only whitespace is no token', () => {
    for (const token of ['   ', '\n', '\r\n', '\t\n']) {
        assert.throws(
            () => createClient({ token }),
            ConfigurationError,
            JSON.stringify(token),
        )
    }
})

test('a write whose success cannot be read keeps the request id and the headers', async () => {
    const client = createClient({
        token: 't',
        fetch: (async () =>
            new Response('{"dry_run":false}', {
                headers: { 'X-Request-Id': 'req_9' },
            })) as unknown as typeof fetch,
    })

    await assert.rejects(
        client.strategies.enable({ id }),
        (error: unknown) =>
            error instanceof ApiError &&
            error.requestId === 'req_9' &&
            error.headers?.get('X-Request-Id') === 'req_9',
    )
})

test('a replayed rotate-webhook answer without the URL is secret_not_replayed, applied and not to be retried', async t => {
    const replay = {
        applied: true,
        replayed: true,
        message: 'This change was already applied.',
    }
    const { server, url, seen } = await serve(() => ({
        status: 200,
        headers: { 'Idempotent-Replayed': 'true', 'X-Request-Id': 'req-7' },
        body: { dry_run: false, result: replay, preview: null },
    }))
    t.after(() => server.close())
    const client = createClient({ token: 't', baseUrl: url })

    await assert.rejects(
        client.strategies.rotateWebhook({
            id: 's',
            idempotencyKey: 'rotate-1',
        }),
        (error: unknown) => {
            assert.ok(error instanceof ApiError)
            assert.equal(error.code, 'secret_not_replayed')
            assert.equal(error.retryable, false)
            assert.equal(error.outcomeUnknown, false)
            assert.equal(error.status, 200)
            assert.equal(error.requestId, 'req-7')
            assert.equal(error.idempotencyKey, 'rotate-1')
            assert.equal(error.headers?.get('Idempotent-Replayed'), 'true')
            assert.match(error.message, /strategies\.getWebhook/)
            assert.match(error.message, /new Idempotency-Key/)

            return true
        },
    )
    assert.equal(seen.length, 1)
})

test('a rotate-webhook answer with the URL is returned, replayed or not', async t => {
    const webhook = { webhook_id: 'w', url: 'https://example.test/hook' }
    const { server, url } = await serve((_request, attempt) => ({
        status: 200,
        headers: { 'Idempotent-Replayed': String(attempt > 1) },
        body: {
            dry_run: false,
            result:
                attempt > 1
                    ? { ...webhook, applied: true, replayed: true }
                    : webhook,
            preview: null,
        },
    }))
    t.after(() => server.close())
    const client = createClient({ token: 't', baseUrl: url })

    for (let attempt = 0; attempt < 2; attempt++) {
        const rotated = await client.strategies.rotateWebhook({ id: 's' })
        assert.equal(rotated.url, webhook.url)
    }
})

const answers = (status: number, text: string): typeof fetch =>
    (async () =>
        new Response(text, {
            status,
            headers: { 'X-Request-Id': 'req-3' },
        })) as unknown as typeof fetch

const decodeError = async (call: Promise<unknown>): Promise<ApiError> => {
    const error = await call.then(
        () => undefined,
        (thrown: unknown) => thrown,
    )
    assert.ok(error instanceof ApiError, String(error))
    assert.equal(error.status, 200)

    return error
}

test('a successful answer of a wrong shape is the SDK error with the body, never a raw TypeError', async () => {
    const client = createClient({
        token: 't',
        fetch: answers(200, '{"email":"trader@example.com"}'),
    })

    for (const call of [
        () => client.brokers.list(),
        () => client.brokers.listAll().next(),
    ]) {
        const error = await decodeError(call())
        assert.equal(error.code, 'unexpected_response')
        assert.equal(error.requestId, 'req-3')
        assert.equal(error.body, '{"email":"trader@example.com"}')
        assert.doesNotMatch(error.message, /trader/)
    }
})

test('a decode error keeps the body exactly, and no message or cause repeats it', async () => {
    const html = '<html>trader@example.com</html>'
    const client = createClient({ token: 't', fetch: answers(200, html) })
    const error = await decodeError(client.account.get())

    assert.equal(error.body, html)
    assert.doesNotMatch(inspect(error.cause), /trader/)
    assert.doesNotMatch(error.message, /trader/)

    const written = '{"dry_run":false,"result":null}'
    const write = await decodeError(
        createClient({
            token: 't',
            fetch: answers(200, written),
        }).strategies.enable({ id }),
    )
    assert.equal(write.body, written)
})

test('no error of an operation whose answer holds a secret keeps the successful body', async () => {
    for (const text of [
        '<html>s3cret</html>',
        '{"url":"s3cret","dry_run":false,"result":null}',
        '["s3cret"]',
    ]) {
        const client = createClient({ token: 't', fetch: answers(200, text) })
        const calls = [
            () => client.streaming.open(),
            ...(text.startsWith('{')
                ? []
                : [() => client.strategies.rotateWebhook({ id })]),
            ...(text.startsWith('{')
                ? []
                : [() => client.strategies.getWebhook({ id })]),
        ]

        for (const call of calls) {
            const error = await decodeError(call())
            assert.equal(error.body, undefined)
            assert.match(error.message, /body was left out/)
            assert.doesNotMatch(inspect(error, { depth: 9 }), /s3cret/)
        }
    }
})

test('a hook that fails after a write keeps the body unless the answer holds a secret', async () => {
    const answer =
        '{"dry_run":false,"result":{"webhook_id":"w","url":"s3cret"}}'
    const client = createClient({
        token: 't',
        fetch: answers(200, answer),
        onResponse: () => {
            throw new Error('hook')
        },
    })

    const kept = await decodeError(client.strategies.enable({ id }))
    assert.equal(kept.body, answer)

    const secret = await decodeError(client.strategies.rotateWebhook({ id }))
    assert.equal(secret.body, undefined)
    assert.match(secret.message, /body was left out/)
})

test('an explicit null list of a PATCH input is sent as null, and an unset one is not sent', async () => {
    const bodies: string[] = []
    const client = createClient({
        token: 't',
        fetch: (async (_input: unknown, init?: RequestInit) => {
            bodies.push(String(init?.body))

            return new Response('{}')
        }) as unknown as typeof fetch,
    })

    for (const call of [
        () => client.strategies.update({ id, body: { tradingWindows: null } }),
        () =>
            client.subscriptions.update({
                id,
                body: { tradingWindows: null },
            }),
        () => client.trades.update({ id, body: { tradingWindows: null } }),
        () => client.strategies.update({ id, body: { name: 'n' } }),
    ]) {
        await call().catch(() => undefined)
    }

    assert.deepEqual(bodies, [
        '{"trading_windows":null}',
        '{"trading_windows":null}',
        '{"trading_windows":null}',
        '{"name":"n"}',
    ])
})

test('a rotate-webhook answer without a usable URL is secret_not_replayed, never a success or a decode error', async () => {
    for (const [result, replayed, message] of [
        ['null', false, /had no URL/],
        ['{"webhook_id":"w"}', false, /had no URL/],
        ['{"webhook_id":"w","url":null}', false, /had no URL/],
        ['{"webhook_id":"w","url":""}', false, /had no URL/],
        ['{"applied":true,"replayed":true}', false, /already rotated/],
        ['{"webhook_id":"w","url":""}', true, /already rotated/],
    ] as const) {
        const client = createClient({
            token: 't',
            fetch: (async () =>
                new Response(
                    `{"dry_run":false,"result":${result},"preview":null}`,
                    {
                        headers: replayed
                            ? { 'Idempotent-Replayed': 'true' }
                            : {},
                    },
                )) as unknown as typeof fetch,
        })

        await assert.rejects(
            client.strategies.rotateWebhook({ id }),
            (error: unknown) => {
                assert.ok(error instanceof ApiError, result)
                assert.equal(error.code, 'secret_not_replayed', result)
                assert.equal(error.outcomeUnknown, false)
                assert.equal(error.retryable, false)
                assert.match(error.message, message)
                assert.match(error.message, /strategies\.getWebhook/)

                return true
            },
        )
    }
})

const throwing = (thrown: () => unknown): typeof fetch =>
    (async () => {
        throw thrown()
    }) as unknown as typeof fetch

test('whatever a custom HTTP client raises on a write, the outcome is unknown and the key is kept', async () => {
    for (const thrown of [
        () => new Error('boom'),
        () => new RangeError('boom'),
        () => 'boom',
        () => new ApiError('boom', { status: 500 }),
        () => new TradersPostError('boom'),
    ]) {
        const client = createClient({ token: 't', fetch: throwing(thrown) })

        await assert.rejects(
            client.orders.create({ id, body: order, idempotencyKey: 'k1' }),
            (error: unknown) =>
                error instanceof TradersPostError &&
                error.outcomeUnknown &&
                !error.retryable &&
                error.idempotencyKey === 'k1',
        )
    }
})

test('what a custom HTTP client raised is not printed with the error; its class and code are', async () => {
    const client = createClient({
        token: 't',
        fetch: throwing(
            () =>
                new TypeError('request {"token":"s3cret"} failed', {
                    cause: Object.assign(new Error('s3cret'), {
                        code: 'ECONNRESET',
                    }),
                }),
        ),
    })

    await assert.rejects(client.account.get(), (error: unknown) => {
        assert.ok(error instanceof APIConnectionError)
        assert.doesNotMatch(inspect(error, { depth: 9 }), /s3cret/)
        assert.match(error.message, /TypeError/)
        assert.equal((error.cause as { code?: string }).code, 'ECONNRESET')

        return true
    })

    const oauth = new OAuth({
        clientId: 'app-1',
        fetch: throwing(() => new Error('body had s3cret')),
    })

    await assert.rejects(
        oauth.refresh({ refreshToken: 'r' }),
        (error: unknown) => {
            assert.ok(error instanceof APIConnectionError)
            assert.doesNotMatch(inspect(error, { depth: 9 }), /s3cret/)

            return true
        },
    )
})

test('a failing hook is the cause after a write, except of an operation whose answer holds a secret', async () => {
    const thrown = new RangeError('saw s3cret')
    const client = createClient({
        token: 't',
        fetch: (async () =>
            new Response(
                '{"dry_run":false,"result":{"webhook_id":"w","url":"u"}}',
            )) as unknown as typeof fetch,
        onResponse: () => {
            throw thrown
        },
    })

    await assert.rejects(
        client.strategies.enable({ id }),
        (error: unknown) => (error as Error).cause === thrown,
    )
    await assert.rejects(
        client.strategies.rotateWebhook({ id }),
        (error: unknown) => {
            assert.ok(error instanceof ApiError)
            assert.equal(error.cause, undefined)
            assert.match(error.message, /RangeError/)
            assert.doesNotMatch(inspect(error), /s3cret/)

            return true
        },
    )
})

const never = <T>(): Promise<T> => new Promise<T>(() => undefined)

/** A body that sends its start and then nothing, and ignores every signal. */
const stalledBody = (cancelled: { count: number }): Response =>
    new Response(
        new ReadableStream({
            start: controller => controller.enqueue(new Uint8Array([123])),
            cancel: () => {
                cancelled.count++
            },
        }),
    )

test(
    'the timeout ends a call whose token provider never answers, and nothing was sent',
    { timeout: 5000 },
    async () => {
        let sends = 0
        const client = createClient({
            tokenProvider: () => never<string>(),
            timeout: 30,
            fetch: (async () => {
                sends++

                return new Response('{}')
            }) as unknown as typeof fetch,
        })

        await assert.rejects(
            client.orders.create({ id, body: order }),
            (error: unknown) =>
                error instanceof APITimeoutError &&
                !error.outcomeUnknown &&
                error.retryable,
        )
        assert.equal(sends, 0)
    },
)

test(
    'the timeout ends a call whose fetch or body ignores the signal; a write is then of unknown outcome',
    { timeout: 5000 },
    async () => {
        const cancelled = { count: 0 }

        for (const send of [
            () => never<Response>(),
            async () => stalledBody(cancelled),
        ]) {
            const client = createClient({
                token: 't',
                timeout: 30,
                fetch: send as unknown as typeof fetch,
            })

            await assert.rejects(
                client.orders.create({ id, body: order, idempotencyKey: 'k2' }),
                (error: unknown) =>
                    error instanceof APITimeoutError &&
                    error.outcomeUnknown &&
                    !error.retryable &&
                    error.idempotencyKey === 'k2',
            )
        }

        assert.equal(cancelled.count, 1)
    },
)

test(
    'what an abandoned fetch or token provider raises later is swallowed',
    { timeout: 5000 },
    async () => {
        const later = () =>
            new Promise<never>((_resolve, reject) =>
                setTimeout(() => reject(new Error('late')), 40),
            )

        for (const config of [
            { token: 't', fetch: later as unknown as typeof fetch },
            { tokenProvider: later },
        ]) {
            const client = createClient({ ...config, timeout: 10 })

            await assert.rejects(client.account.get(), APITimeoutError)
        }

        await new Promise(resolve => setTimeout(resolve, 80))
    },
)

test(
    'the OAuth timeout ends a request whose fetch or body ignores the signal',
    { timeout: 5000 },
    async () => {
        const cancelled = { count: 0 }

        for (const send of [
            () => never<Response>(),
            async () => stalledBody(cancelled),
        ]) {
            const oauth = new OAuth({
                clientId: 'app-1',
                timeout: 30,
                fetch: send as unknown as typeof fetch,
            })

            await assert.rejects(
                oauth.refresh({ refreshToken: 'r' }),
                APITimeoutError,
            )
        }

        assert.equal(cancelled.count, 1)
    },
)

test(
    'closing a stream ends a session request whose fetch ignores the signal',
    { timeout: 5000 },
    async () => {
        const client = createClient({
            token: 't',
            timeout: 0,
            fetch: (() => never<Response>()) as unknown as typeof fetch,
        })
        const stream = client.stream({
            webSocket: class {} as never,
            subscriptions: [{ channels: ['quotes'], symbols: ['AAPL'] }],
        })
        const started = stream.start()
        await new Promise(resolve => setTimeout(resolve, 20))

        await stream.close()
        await started
    },
)

test('an async onResponse hook that rejects is handled like one that throws', async () => {
    const answer = (async () =>
        new Response(
            '{"dry_run":false,"result":{"id":"x"}}',
        )) as unknown as typeof fetch
    const client = createClient({
        token: 't',
        fetch: answer,
        onResponse: async () => {
            throw new Error('async hook')
        },
    })

    await assert.rejects(
        client.orders.create({ id, body: order, idempotencyKey: 'k3' }),
        (error: unknown) =>
            error instanceof ApiError &&
            error.code === 'on_response_failed' &&
            error.outcomeUnknown &&
            error.idempotencyKey === 'k3',
    )
    await assert.rejects(client.account.get(), /async hook/)
})

test('a redirect address that cannot be read is not repeated by the error or its cause', () => {
    assert.throws(
        () =>
            parseCallback(
                '/callback?code=s3cret-code&state=s',
                's',
                'https://api.example',
            ),
        (error: unknown) =>
            error instanceof InvalidArgumentError &&
            !inspect(error, { depth: 9 }).includes('s3cret-code'),
    )
})

test('a call whose signal is already aborted is not handed to a fetch that ignores the signal', async () => {
    let sends = 0
    const client = createClient({
        token: 't',
        fetch: (async () => {
            sends++

            return new Response('{"dry_run":false,"result":{"id":"x"}}')
        }) as unknown as typeof fetch,
    })
    const signal = AbortSignal.abort()

    await assert.rejects(
        client.orders.create(
            { id, body: order, idempotencyKey: 'k4' },
            { signal },
        ),
        { name: 'AbortError' },
    )
    await assert.rejects(client.account.get({ signal }), { name: 'AbortError' })
    assert.equal(sends, 0)
})

test('a write aborted after a fetch that ignores the signal took it carries its key and an unknown outcome', async () => {
    const caller = new AbortController()
    const client = createClient({
        token: 't',
        fetch: (() => {
            caller.abort()

            return new Promise<Response>(() => undefined)
        }) as unknown as typeof fetch,
    })

    await assert.rejects(
        client.orders.create(
            { id, body: order, idempotencyKey: 'k5' },
            { signal: caller.signal },
        ),
        (error: unknown) =>
            error instanceof APIConnectionError &&
            error.outcomeUnknown &&
            error.idempotencyKey === 'k5',
    )
})

/** An answer as of a `fetch` that is not the web one: its body is a Node stream, or there is no answer at all. */
function lateFetch(answer: unknown): typeof fetch {
    return (async () => {
        await new Promise(resolve => setTimeout(resolve, 30))

        return answer
    }) as unknown as typeof fetch
}

test('a late answer without a web body is left behind without a crash, its stream destroyed', async () => {
    const body = Readable.from(['{}'])

    for (const answer of [{ status: 200, body }, undefined]) {
        const client = createClient({
            token: 't',
            fetch: lateFetch(answer),
            timeout: 5,
        })

        await assert.rejects(
            client.orders.create({ id, body: order, idempotencyKey: 'k6' }),
            { name: 'APITimeoutError' },
        )
        // An unhandled rejection from the late answer would fail this test.
        await new Promise(resolve => setTimeout(resolve, 60))
    }

    assert.equal(body.destroyed, true)
})

test('an unreachable host or network, or a refusal, is "not sent" only when connecting failed', async t => {
    const failure = (code: string, syscall?: string) =>
        Object.assign(new Error(`${syscall ?? ''} ${code}`), { code, syscall })
    const causes: [Error, boolean][] = []

    for (const code of ['EHOSTUNREACH', 'ENETUNREACH', 'ECONNREFUSED']) {
        const several = Object.assign(
            new AggregateError([failure(code, 'connect')]),
            { code },
        )

        causes.push(
            [failure(code, 'connect'), false],
            [several, false],
            [failure(code, 'read'), true],
            [failure(code, 'write'), true],
            [failure(code), true],
        )
    }

    for (const [cause, unknown] of causes) {
        // One mock at a time: stacked ones would not be restored to the real fetch.
        t.mock.restoreAll()
        t.mock.method(globalThis, 'fetch', async () => {
            throw new TypeError('fetch failed', { cause })
        })
        const client = createClient({ token: 't' })

        await assert.rejects(
            client.orders.create({ id, body: order, idempotencyKey: 'k7' }),
            { outcomeUnknown: unknown, retryable: !unknown },
            cause.message,
        )
    }
})

test('a write without an answer through a fetch of the caller is unknown, whatever its error says: it may retry by itself', async () => {
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'CERT_HAS_EXPIRED']) {
        const client = createClient({
            token: 't',
            fetch: (async () => {
                throw new TypeError('fetch failed', {
                    cause: Object.assign(new Error(code), {
                        code,
                        syscall: 'connect',
                    }),
                })
            }) as unknown as typeof fetch,
        })

        await assert.rejects(
            client.orders.create({ id, body: order, idempotencyKey: 'k8' }),
            { retryable: false, outcomeUnknown: true, idempotencyKey: 'k8' },
            code,
        )
        await assert.rejects(client.account.get(), {
            retryable: true,
            outcomeUnknown: false,
        })
    }
})

test('a late stream that emits an error when it is destroyed does not crash', async () => {
    const body = new Readable({
        read() {},
        destroy(_error, callback) {
            callback(new Error('aborted'))
        },
    })
    const client = createClient({
        token: 't',
        fetch: lateFetch({ status: 200, body }),
        timeout: 5,
    })

    await assert.rejects(client.account.get(), { name: 'APITimeoutError' })
    // An error event nobody listens to would fail this test.
    await new Promise(resolve => setTimeout(resolve, 60))

    assert.equal(body.destroyed, true)
})

test('a base URL with a query or a fragment is refused: the paths are appended to it', () => {
    for (const suffix of ['?x=1', '#x', '?', '#', '/v?x=1']) {
        assert.throws(
            () =>
                createClient({
                    token: 't',
                    baseUrl: `https://api.example.com${suffix}`,
                }),
            { name: 'ConfigurationError' },
            suffix,
        )
    }
})

test('a 409 to a write without a readable code is unknown: it may have been idempotency_in_progress', async () => {
    for (const body of [
        '',
        '{"code":',
        'conflict',
        '{}',
        'null',
        '{"code":""}',
    ]) {
        const client = createClient({
            token: 't',
            fetch: (async () =>
                new Response(body, {
                    status: 409,
                })) as unknown as typeof fetch,
        })

        await assert.rejects(
            client.orders.create({ id, body: order, idempotencyKey: 'k9' }),
            {
                retryable: false,
                outcomeUnknown: true,
                idempotencyKey: 'k9',
            },
            body,
        )
        await assert.rejects(client.account.get(), { outcomeUnknown: false })
    }
})

test('a plus sign in a query value is sent as %2B', async () => {
    let requested = ''
    const client = createClient({
        token: 't',
        fetch: (async (input: string) => {
            requested = input

            return new Response('{"data":[],"has_more":false}')
        }) as unknown as typeof fetch,
    })

    await client.strategies
        .list({ limit: 1, cursor: 'a+b c' })
        .catch(() => undefined)

    assert.match(requested, /cursor=a%2Bb%20c/)
})

test('whether the fetch is the caller its own is read once: removing it later changes no verdict', async () => {
    const options: ClientOptions = {
        token: 't',
        fetch: (async () => {
            throw new TypeError('fetch failed', {
                cause: Object.assign(new Error('ENOTFOUND'), {
                    code: 'ENOTFOUND',
                }),
            })
        }) as unknown as typeof fetch,
    }
    const client = createClient(options)

    options.fetch = undefined

    await assert.rejects(
        client.orders.create({ id, body: order, idempotencyKey: 'k10' }),
        { retryable: false, outcomeUnknown: true },
    )
})

/** A `fetch` that answers nothing and records where each request went. */
function unanswered(urls: string[]): typeof fetch {
    return (async (input: string) => {
        urls.push(input)

        throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }),
        })
    }) as unknown as typeof fetch
}

test('options that a class, a prototype or a hidden property holds are the client its options', async () => {
    const urls: string[] = []
    const mine = 'https://mine.example'
    const fetch = unanswered(urls)

    class Getters {
        #url = mine
        token = 't'
        get baseUrl() {
            return this.#url
        }
        get fetch() {
            return fetch
        }
    }

    class Inherited extends Getters {}

    const configs: ClientOptions[] = [
        new Getters(),
        new Inherited(),
        Object.assign(Object.create({ baseUrl: mine, fetch }), { token: 't' }),
        Object.defineProperty({ token: 't', baseUrl: mine }, 'fetch', {
            value: fetch,
        }),
    ]

    for (const config of configs) {
        for (const build of [createClient, TradersPostClient.fromEnv]) {
            urls.length = 0

            await assert.rejects(
                build(config).orders.create({ id, body: order }),
                { retryable: false, outcomeUnknown: true },
            )
            assert.equal(new URL(urls[0]!).host, 'mine.example')
        }
    }
})

test('a request and the options of a call keep what a class has on its prototype', async () => {
    const seen: { url: string; key: string | null; body: unknown }[] = []
    const client = createClient({
        token: 't',
        fetch: (async (url: string, init: RequestInit) => {
            seen.push({
                url,
                key: new Headers(init.headers).get('Idempotency-Key'),
                body: init.body,
            })

            throw new TypeError('down')
        }) as unknown as typeof fetch,
    })

    class Order {
        get id() {
            return id
        }
        get body() {
            return order
        }
        get idempotencyKey() {
            return 'from-getter'
        }
    }

    class Filter {
        get id() {
            return id
        }
        get symbols() {
            return ['AAPL']
        }
    }

    class Call {
        get idempotencyKey() {
            return 'from-options'
        }
    }

    await assert.rejects(client.orders.create(new Order()))
    await assert.rejects(client.orders.create(new Order(), new Call()))
    await assert.rejects(client.orders.cancelAll(new Filter()))

    assert.deepEqual(
        seen.slice(0, 2).map(request => request.key),
        ['from-getter', 'from-options'],
    )
    assert.ok(seen[0]!.body)
    // Dropped, the filter would cancel every order of the account.
    assert.match(seen[2]!.url, /symbols=AAPL/)
})

test('stream options keep what a class has on its prototype, and a proxied stream works', async () => {
    const client = createClient({ token: 't' })

    class Options {
        get gatewayUrl() {
            return 'wss://staging.example'
        }
    }

    const stream = client.stream(new Options())

    assert.equal(stream.gateway?.host, 'staging.example')

    const proxied = new Proxy(stream, {})

    assert.equal(proxied.options.gatewayUrl, 'wss://staging.example')
    await proxied.close()
})

test('a filter that is null is refused on a write: dropped, it would widen it, to every order of the account at worst', async () => {
    let sends = 0
    const client = createClient({
        token: 't',
        fetch: (async () => {
            sends++

            throw new TypeError('down')
        }) as unknown as typeof fetch,
    })
    // As plain JavaScript may call.
    const orders = client.orders as unknown as Record<
        string,
        (request: object) => Promise<unknown>
    >
    const positions = client.positions as unknown as typeof orders
    const calls = [
        orders.cancelAll!,
        orders.previewCancelAll!,
        orders.cancel!,
        positions.closeAll!,
        positions.previewCloseAll!,
        positions.close!,
    ]

    for (const call of calls) {
        for (const name of ['symbols', 'assetClasses', 'assetClass', 'mode']) {
            await assert.rejects(
                call({ id, orderId: 'o', symbol: 'A', [name]: null }),
                InvalidArgumentError,
                name,
            )
        }
    }

    assert.equal(sends, 0)
    await assert.rejects(
        orders.cancelAll!({ id, symbols: undefined }),
        APIConnectionError,
    )
    assert.equal(sends, 1)
})

test('a hook or a provider that is a method of the caller is called on its own object', async () => {
    const client = createClient(
        new (class {
            token = undefined
            seen = 0
            #value = 't'
            tokenProvider() {
                return this.#value
            }
            onResponse() {
                this.seen++
            }
            fetch = (async () =>
                new Response(
                    '{"dry_run":false,"result":{"id":"x"}}',
                )) as unknown as typeof fetch
        })(),
    )

    class Call {
        #seen = 0
        onResponse() {
            this.#seen++
        }
        get seen() {
            return this.#seen
        }
    }

    const call = new Call()

    await client.orders.create({ id, body: order }, call)
    assert.equal(call.seen, 1)
})

test('a getter that throws rejects the call, with nothing sent', async () => {
    let sends = 0
    const client = createClient({
        token: 't',
        fetch: (async () => {
            sends++

            return new Response('{}')
        }) as unknown as typeof fetch,
    })
    const broken = {
        get id(): string {
            throw new Error('broken getter')
        },
    }
    const created = client.orders.create(broken as never)
    const listed = client.strategies.listAll(broken as never)

    await assert.rejects(created, /broken getter/)
    await assert.rejects(async () => listed.next(), /broken getter/)
    assert.equal(sends, 0)
})

/** A server that writes `head` of an answer and `bytes` of its body, and then does what `then` does to the connection. */
async function broken(
    status: number,
    headers: Record<string, string>,
    bytes: Buffer,
    then: 'end' | 'fin',
): Promise<{ url: string; close: () => void }> {
    const server = createServer((request, response) => {
        request.resume()

        if (then === 'end') {
            response.writeHead(status, headers)
            response.end(bytes)

            return
        }

        response.writeHead(status, { ...headers, 'Content-Length': '999' })
        response.write(bytes)
        setTimeout(() => request.socket.end(), 20)
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address !== null && typeof address === 'object')

    return {
        url: `http://127.0.0.1:${address.port}`,
        close: () => {
            server.closeAllConnections()
            server.close()
        },
    }
}

const UNPACKABLE: [string, Buffer][] = [
    ['gzip', Buffer.alloc(0)],
    ['gzip', Buffer.from('plain text')],
    ['gzip', gzipSync('{"code":"order_refused"}').subarray(0, 14)],
    ['deflate', Buffer.from('plain text')],
    ['br', Buffer.from('plain text')],
    ['x-unknown', Buffer.from('plain text')],
]

test('an error answer whose body cannot be unpacked keeps its status; a write it leaves in doubt is unknown', async t => {
    for (const [encoding, bytes] of UNPACKABLE) {
        for (const status of [408, 409, 422, 500, 502, 503, 504]) {
            const { url, close } = await broken(
                status,
                { 'Content-Encoding': encoding, 'Retry-After': '1' },
                bytes,
                'end',
            )
            t.after(close)
            const client = createClient({ token: 't', baseUrl: url })
            const unknown = status !== 422
            const name = `${status} ${encoding} ${bytes.length}`

            for (const write of [
                () =>
                    client.orders.create({
                        id,
                        body: order,
                        idempotencyKey: 'k11',
                    }),
                () => client.strategies.enable({ id, idempotencyKey: 'k11' }),
            ]) {
                await assert.rejects(write(), (error: unknown) => {
                    assert.ok(error instanceof ApiError, name)
                    assert.deepEqual(
                        [
                            error.status,
                            error.outcomeUnknown,
                            error.retryable,
                            error.idempotencyKey,
                        ],
                        [status, unknown, false, 'k11'],
                        name,
                    )

                    return true
                })
            }

            await assert.rejects(client.account.get(), { status })
            close()
        }
    }
})

test('an error answer the connection cuts off is still no answer, packed or not', async t => {
    for (const headers of [{}, { 'Content-Encoding': 'gzip' }] as Record<
        string,
        string
    >[]) {
        const { url, close } = await broken(
            422,
            headers,
            gzipSync('{"code":"order_refused"}').subarray(0, 14),
            'fin',
        )
        t.after(close)

        await assert.rejects(
            createClient({ token: 't', baseUrl: url }).orders.create({
                id,
                body: order,
            }),
            (error: unknown) =>
                error instanceof APIConnectionError && error.outcomeUnknown,
        )
    }
})
