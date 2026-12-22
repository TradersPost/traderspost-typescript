import {
    ProblemFromJSON,
    instanceOfProblem,
} from '../generated/src/models/Problem'
import { Configuration, type Middleware } from '../generated/src/runtime'
import {
    APIConnectionError,
    APITimeoutError,
    ConfigurationError,
    InvalidArgumentError,
    errorFor,
} from './errors'
import {
    callOptions,
    PROTECTED_HEADERS,
    sentKeys,
    withoutCall,
    type ResponseInfo,
} from './internal'
import { VERSION } from './version'
import operations, {
    type TradersPostClient as ClientInterface,
} from './operations.gen'
import { createStream, type StreamOptions } from './stream'

export interface ClientOptions {
    /** A personal API token or an OAuth access token. Default: the environment variable `TRADERSPOST_TOKEN` (Node.js and other runtimes with `process.env`). */
    token?: string | undefined
    /**
     * Instead of `token`: a function you write that returns the current access token, for tokens that change (an OAuth access token
     * lasts an hour). Called before every request, and so before every streaming session is opened (the first connection, each renewal
     * and each reconnect). The SDK keeps nothing of what it returns and refreshes nothing by itself. A function that throws, or returns
     * no token, fails that call with a `ConfigurationError` (your error is its `cause`) before anything is sent. Pass `token` or
     * `tokenProvider`, never both.
     */
    tokenProvider?: (() => string | Promise<string>) | undefined
    /**
     * Default `https://api.traderspost.io`, which is production: a script that trades there trades with real accounts. Point
     * development and tests elsewhere with this option. No environment variable is read for it, so a stray variable can never send
     * your token to another server.
     */
    baseUrl?: string | undefined
    /**
     * The WebSocket gateway `client.stream()` connects to instead of the one the streaming session names (`wss://relay.internal:8443`);
     * the `gatewayUrl` of a stream's own options wins. Default: the session's own address. No environment variable is read for it
     * (`TradersPostClient.fromEnv()` is the opt-in that reads `TRADERSPOST_GATEWAY_URL`).
     */
    gatewayUrl?: string | undefined
    /** Milliseconds to wait for the whole answer (start and body). Default 30000; 0 waits forever. */
    timeout?: number | undefined
    /** The `fetch` to use (undici's `fetch` with a proxy agent, a test double, ...). Default: the global one. */
    fetch?: typeof fetch | undefined
    /** Appended to the User-Agent header, e.g. `my-app/1.2`. */
    userAgentSuffix?: string | undefined
    /** Called with the answer of every call, success or failure, rate limit headers, `replayed`, request id. */
    onResponse?: ((info: ResponseInfo) => void) | undefined
}

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const READ_REPEATABLE = new Set([429, 502, 503, 504])
/** Error codes of a connection that failed before the request was written: nothing can have been applied. */
const BEFORE_SEND = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'UND_ERR_CONNECT_TIMEOUT',
])
export const DEFAULT_BASE_URL = 'https://api.traderspost.io'
export const DEFAULT_TIMEOUT = 30_000

function environment(name: string): string | undefined {
    return typeof process !== 'undefined'
        ? process.env?.[name] || undefined
        : undefined
}

function runtime(): string | undefined {
    return typeof process !== 'undefined' && process.versions?.node
        ? `node/${process.versions.node}`
        : undefined
}

/** The deepest reason of a failed fetch (`ECONNREFUSED connect ECONNREFUSED 127.0.0.1:443`), for the message of the error. */
function reason(error: unknown): string {
    const parts: string[] = []

    for (let cause = error; cause instanceof Error; cause = cause.cause) {
        const code = (cause as { code?: unknown }).code
        const text =
            typeof code === 'string'
                ? `${code} ${cause.message}`
                : cause.message

        if (text !== '' && !parts.some(part => part.includes(text))) {
            parts.push(text)
        }
    }

    return parts.length === 0 ? 'unknown reason' : parts[parts.length - 1]
}

/** The longest wait or lifetime, in seconds, the SDK believes from a server: ten years. A larger number is a hostile or broken one. */
export const MAX_SERVER_SECONDS = 315_360_000

/**
 * The seconds a `Retry-After` header asks for, from delay-seconds or an HTTP date, at most ten years; undefined when it is absent
 * or not understood. A negative number is not a wait: none.
 */
export function retryAfterSeconds(header: string | null): number | undefined {
    if (header === null) {
        return undefined
    }

    const seconds = Number(header)

    if (header.trim() !== '' && !Number.isNaN(seconds)) {
        return seconds < 0 ? undefined : Math.min(seconds, MAX_SERVER_SECONDS)
    }

    const date = Date.parse(header)

    return Number.isNaN(date)
        ? undefined
        : Math.min(Math.max((date - Date.now()) / 1000, 0), MAX_SERVER_SECONDS)
}

/**
 * Whether a failed connection never got as far as sending the request (refused, DNS, an untrusted certificate), by the codes along the
 * error's causes. Another TLS error (`ERR_SSL_...`) is not one: it can come after the request was sent.
 */
function failedBeforeSend(error: unknown): boolean {
    for (let cause = error; cause instanceof Error; cause = cause.cause) {
        const code = (cause as { code?: unknown }).code

        if (
            typeof code === 'string' &&
            (BEFORE_SEND.has(code) ||
                /^(CERT_|ERR_TLS_CERT_|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED)/.test(
                    code,
                ))
        ) {
            return true
        }
    }

    return false
}

function notify(
    response: Response,
    method: string,
    url: string,
    hooks: (((info: ResponseInfo) => void) | undefined)[],
): void {
    const info: ResponseInfo = {
        method,
        url,
        status: response.status,
        headers: response.headers,
        requestId: response.headers.get('X-Request-Id') ?? undefined,
        replayed: response.headers.get('Idempotent-Replayed') === 'true',
    }

    for (const hook of hooks) {
        hook?.(info)
    }
}

/**
 * The one try of a call: `base` with the call's timeout and signal, until the body of the answer has been read in full (a stalled
 * body is abandoned by the timeout and by the caller's signal like a stalled start); failures are APIConnectionError or
 * APITimeoutError. An abort by the caller is left as it is, except of a write that was sent with a key: that is an
 * APIConnectionError with the key and an unknown outcome, the abort as its `cause`. The answer is returned with its body in memory. `write` says whether a
 * failure may have come after the change was made, which it did unless the connection failed before the request was sent. The SDK
 * never sends a call again: the caller decides.
 */
async function once(
    base: typeof fetch,
    input: Parameters<typeof fetch>[0],
    init: RequestInit,
    caller: AbortSignal | undefined,
    timeout: number,
    write: boolean,
    preview: boolean,
    idempotencyKey: string | undefined,
): Promise<Response> {
    const controller = new AbortController()
    let timedOut = false
    const abort = () => controller.abort(caller?.reason)
    const abortedBeforeSend = caller?.aborted === true

    if (abortedBeforeSend) {
        abort()
    } else {
        caller?.addEventListener('abort', abort, { once: true })
    }

    const timer =
        timeout > 0
            ? setTimeout(() => {
                  timedOut = true
                  controller.abort()
              }, timeout)
            : undefined

    try {
        const response = await base(input, {
            ...init,
            signal: controller.signal,
        })
        const body = await response.arrayBuffer()

        return new Response(body.byteLength === 0 ? null : body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
        })
    } catch (cause) {
        if (caller?.aborted) {
            if (abortedBeforeSend || idempotencyKey === undefined) {
                throw cause
            }

            throw new APIConnectionError(
                'The call was aborted after it was sent: it may have been applied.',
                { cause, idempotencyKey, outcomeUnknown: true },
            )
        }

        const verdict = judge({
            write,
            preview,
            brokerWrite: false,
            noAnswer: timedOut ? 'timeout' : 'connection',
            beforeSend: !timedOut && failedBeforeSend(cause),
        })

        throw timedOut
            ? new APITimeoutError(
                  `The request timed out after ${timeout} ms.`,
                  {
                      cause,
                      idempotencyKey,
                      ...verdict,
                  },
              )
            : new APIConnectionError(
                  `The TradersPost API could not be reached: ${reason(cause)}`,
                  { cause, idempotencyKey, ...verdict },
              )
    } finally {
        clearTimeout(timer)
        caller?.removeEventListener('abort', abort)
    }
}

interface Verdict {
    retryable: boolean
    outcomeUnknown: boolean
}

/**
 * The one place that says what a failure means for the caller, as advice (the SDK itself never repeats a call):
 *
 * - `retryable`: repeating the same call is safe. A read after a 429, 502, 503 or 504 or without an answer; a write only where
 *   nothing can have been applied: a 429 (an order or position write: nothing else), a 503 that carries Retry-After and says neither
 *   `outcome_unknown` nor `Idempotency-Key-Kept: true`, a connection that failed before the request was sent.
 * - `outcomeUnknown`: a write (POST, PUT, PATCH, DELETE) may have been applied and nothing definitive says it was not: a timeout or
 *   a lost connection after the request was sent, a stalled body, a 408, a 502, 503 or 504 that is not `retryable` (a bare one, one
 *   that says so), and for an order or position write any 5xx and a 408. Otherwise never for a read, for another 4xx, or before the
 *   request was sent. An answer to a write whose body says `outcome_unknown: true` is believed whatever its status. A preview changes nothing and is
 *   never unknown. The two are never both true.
 *   A write answered 409 `idempotency_in_progress` is unknown too: it does not say whether the first call was applied.
 *
 * `problem` is the parsed body of the answer, if it parsed.
 */
function judge(input: {
    write: boolean
    preview: boolean
    brokerWrite: boolean
    status?: number
    headers?: Headers
    problem?: unknown
    noAnswer?: 'connection' | 'timeout'
    beforeSend?: boolean
}): Verdict {
    const verdict = decide(input)

    if (input.preview) {
        return { ...verdict, outcomeUnknown: false }
    }

    // A key in progress or kept (409) does not say whether the first call was applied.
    return input.write &&
        (saysUnknown(input.problem) ||
            isInProgress(input.status, input.problem))
        ? { retryable: false, outcomeUnknown: true }
        : verdict
}

function isInProgress(status: number | undefined, problem: unknown): boolean {
    return (
        status === 409 &&
        typeof problem === 'object' &&
        problem !== null &&
        (problem as { code?: unknown }).code === 'idempotency_in_progress'
    )
}

function saysUnknown(problem: unknown): boolean {
    return (
        typeof problem === 'object' &&
        problem !== null &&
        (problem as { outcome_unknown?: unknown }).outcome_unknown === true
    )
}

function decide(input: {
    write: boolean
    brokerWrite: boolean
    status?: number
    headers?: Headers
    problem?: unknown
    noAnswer?: 'connection' | 'timeout'
    beforeSend?: boolean
}): Verdict {
    const { write, brokerWrite, status } = input

    if (status === undefined) {
        // no answer at all
        return write
            ? {
                  retryable: input.beforeSend === true,
                  outcomeUnknown: input.beforeSend !== true,
              }
            : { retryable: true, outcomeUnknown: false }
    }

    if (!write) {
        return {
            retryable: READ_REPEATABLE.has(status),
            outcomeUnknown: false,
        }
    }

    // An order or position write may have reached the broker: any 5xx and a 408 leave its outcome unknown, whatever Retry-After says.
    if (brokerWrite && (status >= 500 || status === 408)) {
        return { retryable: false, outcomeUnknown: true }
    }

    let retryable = status === 429

    if (
        !retryable &&
        status === 503 &&
        !brokerWrite &&
        input.headers?.get('Retry-After') != null &&
        input.headers.get('Idempotency-Key-Kept')?.toLowerCase() !== 'true'
    ) {
        retryable = !saysUnknown(input.problem)
    }

    return {
        retryable,
        outcomeUnknown:
            !retryable &&
            (status === 408 ||
                status === 502 ||
                status === 503 ||
                status === 504),
    }
}

/**
 * What no header value may hold; `Headers` would raise an error that repeats the value, and with it the token. Only the end of a token may
 * be trimmed before this check: a line break at its start is in the middle of `Bearer <token>`.
 */
const UNSENDABLE = /[\x00-\x1f\x7f]/

/**
 * The token of one call, asked from the caller's provider. A failure is raised before anything is sent, so nothing about the call is
 * unknown; no message repeats a token. An abort of the call ends the wait.
 */
async function currentToken(
    provider: () => string | Promise<string>,
    signal: AbortSignal | undefined,
): Promise<string> {
    signal?.throwIfAborted()

    let abort: (() => void) | undefined
    let token: unknown

    try {
        token = await new Promise((resolve, reject) => {
            abort = () => reject(signal?.reason)
            signal?.addEventListener('abort', abort, { once: true })
            Promise.resolve().then(provider).then(resolve, reject)
        })
    } catch (cause) {
        signal?.throwIfAborted()

        throw new ConfigurationError(
            'The token provider failed, so nothing was sent: see the cause.',
            { cause },
        )
    } finally {
        if (abort !== undefined) {
            signal?.removeEventListener('abort', abort)
        }
    }

    if (
        typeof token !== 'string' ||
        token.trim() === '' ||
        UNSENDABLE.test(token.trimEnd())
    ) {
        throw new ConfigurationError(
            'The token provider returned no usable token (a non-empty string without line breaks or other control characters), so nothing was sent.',
        )
    }

    return token
}

/**
 * `fetch` with the User-Agent, the call's timeout and signal over the whole answer, and the `onResponse` hooks. One send per call:
 * the SDK never retries, never backs off and never waits for a `Retry-After`; the caller reads the error (`status`, `retryAfter`,
 * `idempotencyKey`, ...) and decides.
 */
function sendingFetch(
    options: ClientOptions,
    base: typeof fetch,
): typeof fetch {
    const userAgent = [
        `traderspost-typescript/${VERSION}`,
        runtime(),
        options.userAgentSuffix,
    ]
        .filter(Boolean)
        .join(' ')

    return async (input, init) => {
        const call = callOptions(init)
        const headers = new Headers(init?.headers)
        const method = (init?.method ?? 'GET').toUpperCase()

        for (const [name, value] of Object.entries(call.headers ?? {})) {
            headers.set(name, value)
        }

        headers.set('User-Agent', userAgent)

        if (options.tokenProvider !== undefined) {
            headers.set(
                'Authorization',
                `Bearer ${await currentToken(options.tokenProvider, call.signal)}`,
            )
        }

        const response = await once(
            base,
            input,
            { ...withoutCall(init), headers },
            call.signal,
            call.timeout ?? options.timeout ?? DEFAULT_TIMEOUT,
            WRITES.has(method),
            call.preview === true,
            headers.get('Idempotency-Key') ?? undefined,
        )

        const key = headers.get('Idempotency-Key')

        if (key !== null) {
            sentKeys.set(response, key)
        }

        notify(response, method, String(input), [
            options.onResponse,
            call.onResponse,
        ])

        return response
    }
}

/**
 * The checks of a call's own options, before anything is sent (a refusal is an InvalidArgumentError: no protected header, no key
 * on a read or a preview), and an Idempotency-Key on every write: the caller's own (`idempotencyKey` in the request) or a random UUID.
 */
const idempotency: Middleware = {
    async pre({ url, init }) {
        const call = callOptions(init)
        const write = WRITES.has((init.method ?? 'GET').toUpperCase())
        const headers = new Headers(init.headers)
        const path = url.split('?')[0]
        const api = path.indexOf('/v1/')

        // An empty id would call another route: `.../orders/` is not one order.
        if (
            api !== -1 &&
            path
                .slice(api + 4)
                .split('/')
                .includes('')
        ) {
            throw new InvalidArgumentError(
                'An id in the path of this call is empty.',
            )
        }

        for (const name of Object.keys(call.headers ?? {})) {
            if (PROTECTED_HEADERS.has(name.toLowerCase())) {
                throw new InvalidArgumentError(
                    `The header ${name} is set by the SDK and cannot be replaced${
                        name.toLowerCase() === 'idempotency-key'
                            ? ' (the idempotency key has its own option)'
                            : ''
                    }.`,
                )
            }
        }

        // A read and a preview carry no key: refused, never ignored and never sent.
        if (!write && call.idempotencyKey !== undefined) {
            throw new InvalidArgumentError(
                'A read carries no idempotency key: idempotencyKey is for writes.',
            )
        }

        if (
            call.preview === true &&
            (call.idempotencyKey !== undefined ||
                headers.has('Idempotency-Key'))
        ) {
            throw new InvalidArgumentError(
                'A preview carries no idempotency key: it changes nothing, so there is nothing to repeat.',
            )
        }

        // In an order or position request null says nothing, so a member set to null and one left out send the same bytes and an
        // idempotent repeat is the same request. (In strategy settings null does say something: turn this off.)
        const body =
            call.brokerWrite === true && typeof init.body === 'string'
                ? JSON.stringify(
                      JSON.parse(init.body),
                      (_name, value: unknown) =>
                          value === null ? undefined : value,
                  )
                : init.body

        if (!write || call.preview === true) {
            return { url, init: { ...init, body } }
        }

        const key = call.idempotencyKey

        if (key !== undefined && key !== '') {
            headers.set('Idempotency-Key', key)
        } else if (!headers.has('Idempotency-Key')) {
            headers.set('Idempotency-Key', crypto.randomUUID())
        }

        return { url, init: { ...init, body, headers } }
    },
}

const problems: Middleware = {
    async post({ response, init }) {
        if (response.ok) {
            return
        }

        const body = await response.text()
        let json: unknown

        try {
            json = JSON.parse(body)
        } catch {
            json = undefined
        }

        const problem =
            typeof json === 'object' && json !== null && instanceOfProblem(json)
                ? ProblemFromJSON(json)
                : undefined

        const plain =
            typeof json === 'object' &&
            json !== null &&
            'message' in json &&
            typeof json.message === 'string'
                ? json.message
                : undefined
        const method = (init.method ?? 'GET').toUpperCase()

        throw errorFor(
            response.status,
            problem?.detail ||
                problem?.title ||
                plain ||
                response.statusText ||
                `HTTP ${response.status}`,
            {
                status: response.status,
                code: problem?.code,
                problem,
                body,
                requestId:
                    problem?.requestId ??
                    response.headers.get('X-Request-Id') ??
                    undefined,
                retryAfter: retryAfterSeconds(
                    response.headers.get('Retry-After'),
                ),
                headers: response.headers,
                idempotencyKey: WRITES.has(method)
                    ? (new Headers(init.headers).get('Idempotency-Key') ??
                      undefined)
                    : undefined,
                ...judge({
                    write: WRITES.has(method),
                    preview: callOptions(init).preview === true,
                    brokerWrite: callOptions(init).brokerWrite === true,
                    status: response.status,
                    headers: response.headers,
                    problem: json,
                }),
            },
        )
    },
    /** Our own errors, and an abort by the caller, pass through as they are; the generated runtime would wrap them. */
    onError({ error }) {
        throw error
    },
}

/**
 * The client: `client.strategies.list()`, `client.orders.create({ id, body })`, `for await (const s of client.strategies.listAll())`.
 * It is reusable and safe to share between concurrent calls; it holds no connection of its own, until you open a `client.stream()`.
 * It never retries a call: an error carries what you need to decide (`status`, `retryAfter`, `idempotencyKey`, ...).
 *
 * @throws ConfigurationError when there is no token (in `options.token`, `options.tokenProvider` or `TRADERSPOST_TOKEN`), or both
 *   `token` and `tokenProvider` are passed.
 */
export function createClient(options: ClientOptions = {}): ClientInterface {
    if (options.token !== undefined && options.tokenProvider !== undefined) {
        throw new ConfigurationError(
            'Pass either { token } or { tokenProvider } to createClient, not both.',
        )
    }

    const token =
        options.tokenProvider === undefined
            ? (options.token ?? environment('TRADERSPOST_TOKEN'))
            : undefined

    if (
        options.tokenProvider === undefined &&
        (token === undefined || token === '')
    ) {
        throw new ConfigurationError(
            'TradersPost needs an API token: pass { token } or { tokenProvider }, or set the TRADERSPOST_TOKEN environment variable.',
        )
    }

    if (token !== undefined && UNSENDABLE.test(token.trimEnd())) {
        throw new ConfigurationError(
            'The API token holds a line break or another control character, so it cannot be sent.',
        )
    }

    const base = options.fetch ?? globalThis.fetch

    if (typeof base !== 'function') {
        throw new ConfigurationError(
            'There is no global fetch in this runtime: pass { fetch } to createClient.',
        )
    }

    const resources = operations(
        new Configuration({
            basePath: (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, ''),
            // A function, so that printing or inspecting the client never shows the token. With a provider, the fetch sets the header.
            ...(token === undefined ? {} : { accessToken: () => token }),
            fetchApi: sendingFetch(options, base.bind(globalThis)),
            middleware: [idempotency, problems],
        }),
    )

    return {
        ...resources,
        stream: (streamOptions?: StreamOptions) =>
            createStream(
                signal => resources.streaming.open(undefined, { signal }),
                streamOptions?.gatewayUrl === undefined &&
                    options.gatewayUrl !== undefined
                    ? { ...streamOptions, gatewayUrl: options.gatewayUrl }
                    : (streamOptions ?? {}),
            ),
    }
}

/** The client type: `TradersPostClient` is also the home of the opt-in {@link TradersPostClient.fromEnv}. */
export type TradersPostClient = ClientInterface

export const TradersPostClient = {
    /**
     * A client configured from the environment, **only when you call this**: `TRADERSPOST_TOKEN`, `TRADERSPOST_BASE_URL` and
     * `TRADERSPOST_GATEWAY_URL`, and nothing else. An option you pass wins over its variable, and an empty variable counts as unset.
     *
     * Use it for development, tests and CI of your own app, where the environment says which server to talk to. A customer-facing
     * app uses {@link createClient}, which reads only `TRADERSPOST_TOKEN` and can never be pointed elsewhere by a stray variable.
     */
    fromEnv(options: ClientOptions = {}): ClientInterface {
        return createClient({
            ...options,
            token:
                options.token ??
                (options.tokenProvider === undefined
                    ? environment('TRADERSPOST_TOKEN')
                    : undefined),
            baseUrl: options.baseUrl ?? environment('TRADERSPOST_BASE_URL'),
            gatewayUrl:
                options.gatewayUrl ?? environment('TRADERSPOST_GATEWAY_URL'),
        })
    },
}
