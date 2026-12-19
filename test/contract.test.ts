import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { createClient, ProblemError } from '../src'
import {
    AccountApi,
    Configuration,
    ResponseError,
    StrategiesApi,
    instanceOfStrategiesEnablePreviewed,
} from '../generated/src'

// Contract tests: the generated client and the createClient facade against the shared mock of the API (contract/server.js).
// Set CONTRACT_BASE_URL (CI sets http://127.0.0.1:8089); without it they are skipped.
const baseUrl = process.env.CONTRACT_BASE_URL?.replace(/\/$/, '')
const skip = baseUrl
    ? false
    : 'CONTRACT_BASE_URL is not set: start `node contract/server.js` and set it to run the contract tests'
const token = 'contract-test-token'
const strategyId = 'strat-1'
const key = 'key-123'

interface Seen {
    method: string
    path: string
    query: unknown
    headers: Record<string, string>
}

const seen = async (): Promise<Seen[]> =>
    (await fetch(`${baseUrl}/__requests`)).json() as Promise<Seen[]>

const generated = (accessToken: string) =>
    new Configuration({ basePath: baseUrl, accessToken })

beforeEach(async () => {
    if (baseUrl) {
        await fetch(`${baseUrl}/__reset`)
    }
})

test(
    'generated: account get sends the bearer token and parses the account',
    { skip },
    async () => {
        const account = await new AccountApi(generated(token)).accountGet()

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
    'generated: account get with a wrong token raises a ResponseError with status 401',
    { skip },
    async () => {
        const error = await new AccountApi(generated('wrong-token'))
            .accountGet()
            .then(
                () => assert.fail('the call should have been refused'),
                (reason: unknown) => reason,
            )

        assert.ok(error instanceof ResponseError)
        assert.equal(error.response.status, 401)
        assert.equal(
            ((await error.response.json()) as { code: string }).code,
            'invalid_token',
        )
    },
)

test(
    'generated: strategies enable passes the idempotency key',
    { skip },
    async () => {
        const outcome = await new StrategiesApi(
            generated(token),
        ).strategiesEnable({ id: strategyId, idempotencyKey: key })

        assert.equal(
            (outcome as { result: { enabled: boolean } }).result.enabled,
            true,
        )
        assert.equal(
            (outcome as { result: { changed: boolean } }).result.changed,
            true,
        )
        const requests = await seen()
        assert.deepEqual(
            requests.map(r => `${r.method} ${r.path}`),
            ['POST /v1/strategies/strat-1/enable'],
        )
        assert.equal(requests[0].headers['idempotency-key'], key)
        assert.equal(requests[0].headers.authorization, `Bearer ${token}`)
    },
)

test(
    'generated: strategies enable with dry_run answers the previewed branch',
    { skip },
    async () => {
        const outcome = await new StrategiesApi(
            generated(token),
        ).strategiesEnable({ id: strategyId, dryRun: true })

        assert.ok(instanceOfStrategiesEnablePreviewed(outcome))
        assert.equal(outcome.dryRun, true)
        assert.equal(outcome.result, null)
        assert.equal(outcome.preview.wouldChange.length, 1)
        assert.equal(
            outcome.preview.wouldChange[0].id,
            'b80bb774-0288-4fda-81f2-01890375a60c',
        )
        assert.equal(outcome.preview.wouldChange[0].name, 'Momentum')
        const requests = await seen()
        assert.deepEqual(
            requests.map(r => `${r.method} ${r.path}`),
            ['POST /v1/strategies/strat-1/enable'],
        )
        assert.deepEqual(requests[0].query, { dry_run: 'true' })
    },
)

test('facade: account get', { skip }, async () => {
    const account = await createClient({ token, baseUrl }).account.get()

    assert.equal(account.name, 'Wage Capital')
    assert.equal(account.isActive, true)
})

test(
    'facade: account get with a wrong token raises a ProblemError',
    { skip },
    async () => {
        await assert.rejects(
            createClient({ token: 'wrong-token', baseUrl }).account.get(),
            (error: unknown) => {
                assert.ok(error instanceof ProblemError)
                assert.equal(error.status, 401)
                assert.equal(error.code, 'invalid_token')
                return true
            },
        )
    },
)

test(
    'facade: strategies enable passes the idempotency key',
    { skip },
    async () => {
        const outcome = await createClient({
            token,
            baseUrl,
        }).strategies.enable({ id: strategyId, idempotencyKey: key })

        assert.equal(
            (outcome as { result: { changed: boolean } }).result.changed,
            true,
        )
        const requests = await seen()
        assert.deepEqual(
            requests.map(r => r.path),
            ['/v1/strategies/strat-1/enable'],
        )
        assert.equal(requests[0].headers['idempotency-key'], key)
    },
)
