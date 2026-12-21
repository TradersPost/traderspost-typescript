import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import {
    ApiError,
    AuthenticationError,
    ConflictError,
    createClient,
    NotFoundError,
    OrderSide,
    OrderType,
    PaymentRequiredError,
    PermissionDeniedError,
    RateLimitError,
    ServerError,
    TradersPostError,
    ValidationError,
} from '../src'

// Contract tests: the client against the shared mock of the API (contract/server.js).
// Set CONTRACT_BASE_URL (CI sets http://127.0.0.1:8089); without it they are skipped.
const baseUrl = process.env.CONTRACT_BASE_URL?.replace(/\/$/, '')
const skip = baseUrl
    ? false
    : 'CONTRACT_BASE_URL is not set: start `node contract/server.js` and set it to run the contract tests'
const token = 'contract-test-token'
const strategyId = 'strat-1'
const scenario = (suffix: string) => `00000000-0000-0000-0000-${suffix}`

interface Seen {
    method: string
    path: string
    query: Record<string, string>
    headers: Record<string, string>
}

const seen = async (): Promise<Seen[]> =>
    (await fetch(`${baseUrl}/__requests`)).json() as Promise<Seen[]>

const client = (options: { token?: string } = {}) =>
    createClient({ token, baseUrl, ...options })

beforeEach(async () => {
    if (baseUrl) {
        await fetch(`${baseUrl}/__reset`)
    }
})

test(
    'account get sends the bearer token and parses the account',
    { skip },
    async () => {
        const account = await client().account.get()

        assert.equal(account.id, '9a4c2e17-3d58-4b60-a1f9-7c0e5d8b3a26')
        assert.equal(account.name, 'Wage Capital')
        assert.equal(account.isActive, true)
        assert.equal(account.timezone, 'America/New_York')
        const requests = await seen()
        assert.deepEqual(
            requests.map(r => `${r.method} ${r.path}`),
            ['GET /v1/account'],
        )
        assert.equal(requests[0].headers.authorization, `Bearer ${token}`)
    },
)

test(
    'a wrong token raises AuthenticationError with the code of the problem',
    { skip },
    async () => {
        await assert.rejects(
            client({ token: 'wrong-token' }).account.get(),
            (error: unknown) => {
                assert.ok(error instanceof AuthenticationError)
                assert.equal(error.status, 401)
                assert.equal(error.code, 'invalid_token')

                return true
            },
        )
    },
)

test(
    'strategies enable answers the result, sends an Idempotency-Key and no dry run',
    { skip },
    async () => {
        const result = await client().strategies.enable({ id: strategyId })

        assert.equal(result.enabled, true)
        assert.equal(result.changed, true)
        const requests = await seen()
        assert.deepEqual(
            requests.map(r => `${r.method} ${r.path}`),
            ['POST /v1/strategies/strat-1/enable'],
        )
        assert.match(requests[0].headers['idempotency-key'], /^[0-9a-f-]{36}$/)
        assert.deepEqual(requests[0].query, {})
    },
)

test('a key of the caller is the key on the wire', { skip }, async () => {
    await client().strategies.enable({
        id: strategyId,
        idempotencyKey: 'key-123',
    })

    assert.equal((await seen())[0].headers['idempotency-key'], 'key-123')
})

test(
    'strategies previewEnable answers the preview of a dry run',
    { skip },
    async () => {
        const preview = await client().strategies.previewEnable({
            id: strategyId,
        })

        assert.equal(preview.wouldChange.length, 1)
        assert.equal(
            preview.wouldChange[0].id,
            'b80bb774-0288-4fda-81f2-01890375a60c',
        )
        assert.equal(preview.wouldChange[0].name, 'Momentum')
        const requests = await seen()
        assert.equal(requests[0].path, '/v1/strategies/strat-1/enable')
        assert.deepEqual(requests[0].query, { dry_run: 'true' })
    },
)

test(
    'listAll follows the cursor to the end of the list',
    { skip },
    async () => {
        const names: string[] = []

        for await (const strategy of client().strategies.listAll({
            owned: true,
        })) {
            names.push(strategy.name)
        }

        assert.deepEqual(names, ['Momentum', 'Mean reversion'])
        const requests = await seen()
        assert.deepEqual(
            requests.map(r => r.query.cursor),
            [undefined, 'page2'],
        )
    },
)

test(
    'every error kind has its class, with status, code and request id',
    { skip },
    async () => {
        const kinds: [string, new (...args: never[]) => ApiError, number][] = [
            ['000000000401', AuthenticationError, 401],
            ['000000000402', PaymentRequiredError, 402],
            ['000000000403', PermissionDeniedError, 403],
            ['000000000404', NotFoundError, 404],
            ['000000000409', ConflictError, 409],
            ['000000000422', ValidationError, 422],
            ['000000000429', RateLimitError, 429],
            ['000000000500', ServerError, 500],
            ['000000000502', ServerError, 502],
            ['000000000503', ServerError, 503],
        ]

        for (const [suffix, kind, status] of kinds) {
            await assert.rejects(
                client().strategies.get({
                    id: scenario(suffix),
                }),
                (error: unknown) => {
                    assert.ok(
                        error instanceof kind,
                        `${status} is ${kind.name}`,
                    )
                    assert.ok(error instanceof ApiError)
                    assert.equal(error.status, status)
                    assert.equal(error.requestId, `req-${status}`)
                    assert.match(error.message, /The mock answers/)

                    return true
                },
            )
        }
    },
)

test('a 422 lists its fields and a 429 its Retry-After', { skip }, async () => {
    await assert.rejects(
        client().strategies.get({ id: scenario('000000000422') }),
        (error: unknown) => {
            assert.ok(error instanceof ValidationError)
            assert.equal(error.code, 'unprocessable_content')
            assert.deepEqual(
                error.errors.map(e => e.field),
                ['quantity'],
            )

            return true
        },
    )
    await assert.rejects(
        client().strategies.get({
            id: scenario('000000000429'),
        }),
        (error: unknown) =>
            error instanceof RateLimitError && error.retryAfter === 1,
    )
})

test(
    'a 503 is raised once, and the caller repeats the write under the same Idempotency-Key',
    { skip },
    async () => {
        const id = scenario('00000000f503')
        let key: string | undefined

        await assert.rejects(client().strategies.enable({ id }), error => {
            assert.ok(error instanceof ServerError)
            key = error.idempotencyKey

            return error.retryable
        })
        assert.ok(key)

        const result = await client().strategies.enable({
            id,
            idempotencyKey: key,
        })

        assert.equal(result.changed, true)
        const requests = await seen()
        assert.equal(requests.length, 2)
        assert.equal(requests[0].headers['idempotency-key'], key)
        assert.equal(requests[1].headers['idempotency-key'], key)
    },
)

test(
    'a 429 on an order is raised with its Retry-After and key, and sent again by the caller under that key',
    { skip },
    async () => {
        const request = {
            id: scenario('00000000f429'),
            body: {
                symbol: 'AAPL',
                side: OrderSide.Buy,
                orderType: OrderType.Market,
                quantity: '1',
            },
        }
        let key: string | undefined

        await assert.rejects(client().orders.create(request), error => {
            assert.ok(error instanceof RateLimitError)
            assert.equal(error.retryAfter, 1)
            key = error.idempotencyKey

            return true
        })
        assert.ok(key)
        assert.ok(
            await client().orders.create({ ...request, idempotencyKey: key }),
        )

        const requests = await seen()
        assert.deepEqual(
            requests.map(r => r.method),
            ['POST', 'POST'],
        )
        assert.deepEqual(
            requests.map(r => r.headers['idempotency-key']),
            [key, key],
        )
    },
)

test(
    'nothing is sent again by the SDK: a fixed 502 and a 503 are one request each, for a read and a write',
    { skip },
    async () => {
        const order = {
            symbol: 'AAPL',
            side: OrderSide.Buy,
            orderType: OrderType.Market,
            quantity: '1',
        }

        for (const suffix of ['000000000502', '000000000503']) {
            await assert.rejects(
                client().strategies.enable({ id: scenario(suffix) }),
                ServerError,
            )
            await assert.rejects(
                client().strategies.get({ id: scenario(suffix) }),
                ServerError,
            )
            await assert.rejects(
                client().orders.create({ id: scenario(suffix), body: order }),
                ServerError,
            )
            assert.equal((await seen()).length, 3)
            await fetch(`${baseUrl}/__reset`)
        }
    },
)
