import {
    ProblemFromJSON,
    instanceOfProblem,
} from '../generated/src/models/Problem'
import { Configuration, type Middleware } from '../generated/src/runtime'
import {
    APIConnectionError,
    APITimeoutError,
    ApiError,
    ConfigurationError,
    InvalidArgumentError,
    errorFor,
} from './errors'
import {
    callOptions,
    masked,
    PROTECTED_HEADERS,
    readLimited,
    decompressed,
    retryAfterSeconds,
    refusing,
    sentKeys,
    withoutCall,
    type ResponseInfo,
    BODY_LEFT_OUT,
    holdsSecret,
    foreignFailure,
    bounded,
    discardBody,
    keepBody,
    keepNoBody,
    unexpectedAnswer,
} from './internal'
import { VERSION } from './version'
import operations, {
    type TradersPostClient as ClientInterface,
} from './operations.gen'
import { createStream, parseGatewayUrl, type StreamOptions } from './stream'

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
    /**
     * Milliseconds to wait for the whole call: the token provider, then the answer (start and body), also where one of them ignores
     * the signal. Default 30000; 0 waits forever. A time-out before the request is handed to `fetch` sent nothing. After that a write
     * that times out is reported with an unknown outcome, also when the connection never opened: `fetch` does not say whether
     * it did. With the default `fetch`, Node's own connect timeout, which says so, is 10 seconds, so a `timeout` of 10000 or
     * less hides it.
     */
    timeout?: number | undefined
    /**
     * The `fetch` to use (undici's `fetch` with a proxy agent, a test double, ...). Default: the global one. It must not retry: a
     * retry hides that an earlier attempt was delivered. Because the SDK cannot know what it did, a write that got no answer
     * through it is reported with `outcomeUnknown: true` and `retryable: false`, whatever its error says.
     * The same holds for a replaced `globalThis.fetch` or a retrying global dispatcher (undici `setGlobalDispatcher`): it must
     * not retry writes. The SDK takes whatever is in `globalThis.fetch` for its own, and cannot tell.
     * It is called on its own: a method that uses `this` must be bound by you (`transport.fetch.bind(transport)`).
     */
    fetch?: typeof fetch | undefined
    /** Appended to the User-Agent header, e.g. `my-app/1.2`. */
    userAgentSuffix?: string | undefined
    /** Called with the answer of every call, success or failure, rate limit headers, `replayed`, request id. An `async` one is awaited. */
    onResponse?: ((info: ResponseInfo) => void) | undefined
}

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const READ_REPEATABLE = new Set([429, 502, 503, 504])
/** Error codes of a connection that failed before the request was written: nothing can have been applied. */
const BEFORE_SEND = new Set([
    'ENOTFOUND',
    'EAI_AGAIN',
    'UND_ERR_CONNECT_TIMEOUT',
])
/** Error codes that an open connection raises too: only a failure to connect with them is before the send. */
const CONNECT_ONLY = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'])
export const DEFAULT_BASE_URL = 'https://api.traderspost.io'
export const DEFAULT_TIMEOUT = 30_000
/** A streaming session is small: a larger answer is not one, and would be held in memory whole. */
const SESSION_BODY_LIMIT = 1 << 20

function environment(name: string): string | undefined {
    return typeof process !== 'undefined'
        ? process.env?.[name] || undefined
        : undefined
}

/** A web page or a web worker: there the API's CORS answer does not allow a `User-Agent` set by a script, which some browsers would send. */
export function inBrowser(): boolean {
    return (
        runtime() === undefined &&
        ('document' in globalThis || 'WorkerGlobalScope' in globalThis)
    )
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

const TIMEOUT_MESSAGE =
    'The timeout must be a number of milliseconds, 0 (wait for ever) or more.'

/** A negative number or `NaN` would start no timer, which is no limit at all. */
function isTimeout(timeout: number | undefined): boolean {
    return timeout === undefined || timeout >= 0
}

function isHttpUrl(value: string): boolean {
    // The paths of the API are appended to it.
    if (!/^https?:\/\//i.test(value) || /[?#]/.test(value)) {
        return false
    }

    try {
        const url = new URL(value)

        // A password in the address would be repeated by the messages of `fetch`.
        return url.host !== '' && url.username === '' && url.password === ''
    } catch {
        return false
    }
}

/** What an `Idempotency-Key` may hold: visible ASCII and spaces. `Headers` raises a `TypeError` of its own for some of the rest. */
const SENDABLE_KEY = /^[\x20-\x7e]*$/

/** The longest delay a timer takes: a larger one, `Infinity` included, would fire at once. */
const MAX_TIMER_DELAY = 2_147_483_647

/** Whether the error is of a connection being opened: of one address, or of every one that was tried. */
function connecting(error: unknown): boolean {
    const { syscall, errors } = error as {
        syscall?: unknown
        errors?: unknown
    }

    return Array.isArray(errors)
        ? errors.length > 0 && errors.every(connecting)
        : syscall === 'connect'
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
                (CONNECT_ONLY.has(code) && connecting(cause)) ||
                /^(CERT_|ERR_TLS_CERT_|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED)/.test(
                    code,
                ))
        ) {
            return true
        }
    }

    return false
}

async function notify(
    response: Response,
    method: string,
    url: string,
    owners: Pick<ClientOptions, 'onResponse'>[],
): Promise<void> {
    const info: ResponseInfo = {
        method,
        url,
        status: response.status,
        headers: response.headers,
        requestId: response.headers.get('X-Request-Id') ?? undefined,
        replayed: response.headers.get('Idempotent-Replayed') === 'true',
    }

    // Called on the object that holds it: a method of the caller may use `this`.
    for (const owner of owners) {
        // An `async` hook rejects: awaited, so that it fails the call like one that throws.
        await owner.onResponse?.(info)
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
    ownFetch: boolean,
    authorize: ((signal: AbortSignal) => Promise<void>) | undefined,
): Promise<Response> {
    // Until the request is handed to `fetch`, nothing was sent.
    let sent = false
    let answered = false
    const controller = new AbortController()
    let timedOut = false
    const abort = () => controller.abort(caller?.reason)

    if (caller?.aborted) {
        abort()
    } else {
        caller?.addEventListener('abort', abort, { once: true })
    }

    const timer =
        timeout > 0
            ? setTimeout(
                  () => {
                      timedOut = true
                      controller.abort()
                  },
                  Math.min(timeout, MAX_TIMER_DELAY),
              )
            : undefined

    try {
        // The API never redirects, and a followed redirect would send an order, its key and the token again, possibly to another host.
        if (authorize !== undefined) {
            await bounded(authorize(controller.signal), controller.signal)
        }

        // A `fetch` of the caller's may ignore the signal, so an aborted call is never handed to it.
        controller.signal.throwIfAborted()
        sent = true
        const response = await bounded(
            Promise.resolve(
                base(input, {
                    ...init,
                    redirect: 'manual',
                    signal: controller.signal,
                }),
            ),
            controller.signal,
            discardBody,
        )

        answered = true

        // A browser hides the status and the headers of a redirect it did not follow.
        if (response.type === 'opaqueredirect') {
            throw new ApiError(
                'The API answered with a redirect, which the SDK does not follow.',
                { code: 'unexpected_redirect', idempotencyKey },
            )
        }

        const limit = /\/v1\/streaming\/sessions(\?|$)/.test(String(input))
            ? SESSION_BODY_LIMIT
            : Infinity
        let arrived = false
        const body = await readLimited(response, limit, controller.signal)
            .then(received => {
                if (received === undefined) {
                    return undefined
                }

                arrived = true

                return bounded(
                    decompressed(response, received, limit),
                    controller.signal,
                )
            })
            .catch((cause: unknown) => {
                // An error answer that arrived and cannot be unpacked still says its status.
                if (
                    response.ok ||
                    controller.signal.aborted ||
                    !(arrived || unpackFailed(cause))
                ) {
                    throw cause
                }

                return new Uint8Array()
            })

        if (body === undefined) {
            throw new ApiError(
                'The streaming session answer is too large.' + BODY_LEFT_OUT,
                {
                    status: response.status,
                    code: 'unexpected_response',
                    requestId:
                        response.headers.get('X-Request-Id') ?? undefined,
                    headers: response.headers,
                    idempotencyKey,
                    outcomeUnknown: write,
                },
            )
        }

        return new Response(body.byteLength === 0 ? null : body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
        })
    } catch (cause) {
        // The SDK's own, about an answer. One a caller's `fetch` raised on a write leaves its outcome unknown, like any other.
        if (cause instanceof ApiError && (answered || !write)) {
            throw cause
        }

        if (!sent) {
            if (caller?.aborted) {
                throw caller.reason
            }

            if (!timedOut) {
                throw cause
            }
        }

        if (caller?.aborted) {
            if (idempotencyKey === undefined) {
                throw cause
            }

            throw new APIConnectionError(
                'The call was aborted after it was sent: it may have been applied.',
                { cause, idempotencyKey, outcomeUnknown: true },
            )
        }

        const failure =
            ownFetch && sent
                ? foreignFailure(cause)
                : { text: reason(cause), cause }
        const verdict = judge({
            write,
            preview,
            brokerWrite: false,
            noAnswer: timedOut ? 'timeout' : 'connection',
            // A `fetch` of the caller's may have retried: the error of its last attempt says nothing about the ones before.
            beforeSend:
                !sent || (!ownFetch && !timedOut && failedBeforeSend(cause)),
        })

        throw timedOut
            ? new APITimeoutError(
                  `The request timed out after ${timeout} ms.`,
                  {
                      cause: failure.cause,
                      idempotencyKey,
                      ...verdict,
                  },
              )
            : new APIConnectionError(
                  `No whole answer arrived from the TradersPost API (it may have begun): ${failure.text}`,
                  { cause: failure.cause, idempotencyKey, ...verdict },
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
 *   nothing can have been applied: a 429 (an order or position write: never a 503), a 503 that carries Retry-After and does not
 *   say `outcome_unknown`, a connection of the default `fetch` that failed before the request was sent; never with
 *   `Idempotency-Key-Kept: true`.
 * - `outcomeUnknown`: a write (POST, PUT, PATCH, DELETE) may have been applied and nothing definitive says it was not: a timeout or
 *   a lost connection after the request was sent, a stalled body, a 408, a 502, 503 or 504 that is not `retryable` (a bare one, one
 *   that says so), and for an order or position write any 5xx and a 408. Otherwise never for a read, for another 4xx, or before the
 *   request was sent. An answer to a write whose body says `outcome_unknown: true`, or with `Idempotency-Key-Kept: true`, is believed
 *   whatever its status. A preview changes nothing and is
 *   never unknown. The two are never both true.
 *   A write answered 409 `idempotency_in_progress`, or 409 with no code that can be read, is unknown too: it does not say
 *   whether the first call was applied.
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
    unread?: boolean
}): Verdict {
    const verdict = decide(input)

    if (input.preview) {
        return { ...verdict, outcomeUnknown: false }
    }

    // A key in progress or kept (409) does not say whether the first call was applied, and a body that was not read may
    // have been the one to say that a 5xx write is unknown.
    return input.write &&
        (saysUnknown(input.problem) ||
            keyKept(input.headers) ||
            mayBeInProgress(input.status, input.problem) ||
            (input.unread === true && (input.status ?? 0) >= 500))
        ? { retryable: false, outcomeUnknown: true }
        : verdict
}

/**
 * The runtime could not unpack a body: a zlib, brotli or zstd error. A connection that broke names its socket, and a browser
 * names nothing: both are no answer at all.
 */
function unpackFailed(raised: unknown): boolean {
    for (let error = raised; error instanceof Error; error = error.cause) {
        const { code } = error as { code?: unknown }

        if (
            typeof code === 'string' &&
            /^(Z_|ZSTD_|ERR__|ERR_BROTLI|ERR_ZSTD|ERR_PADDING)/.test(code)
        ) {
            return true
        }
    }

    return false
}

/** A packed body that is no JSON was not read: libraries do not report every bad one. */
function unread(headers: Headers, json: unknown): boolean {
    const encoding = headers.get('Content-Encoding')?.trim().toLowerCase()

    return json === undefined && !!encoding && encoding !== 'identity'
}

/** The API keeps a key only when the call may have been applied, on any status. */
function keyKept(headers: Headers | undefined): boolean {
    return headers?.get('Idempotency-Key-Kept')?.toLowerCase() === 'true'
}

/** Every documented 409 has a code: one without a code that can be read may have been `idempotency_in_progress`. */
function mayBeInProgress(
    status: number | undefined,
    problem: unknown,
): boolean {
    const code = (problem as { code?: unknown } | null | undefined)?.code

    return (
        status === 409 &&
        (typeof code !== 'string' ||
            code === '' ||
            code === 'idempotency_in_progress')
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
        !keyKept(input.headers)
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
const UNSENDABLE = /[^\x20-\x7e]/

/** The end of a header value that `Headers` strips itself. `trimEnd()` takes more, such as a byte order mark, which it refuses. */
const HEADER_END = /[\t\n\r ]+$/

/** A header name, and the ends of a header value that `Headers` strips. Its value is held to {@link UNSENDABLE}: Latin-1 would be sent as bytes the server reads otherwise. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const HEADER_EDGES = /^[\t\n\r ]+|[\t\n\r ]+$/g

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
        UNSENDABLE.test(token.replace(HEADER_END, ''))
    ) {
        throw new ConfigurationError(
            'The token provider returned no usable token (a non-empty string without line breaks, control characters or characters outside ASCII), so nothing was sent.',
        )
    }

    return token
}

/**
 * A hook that threw after the answer to a write: what the answer says about the write is kept, a success as an unknown outcome,
 * so the key is not lost and the call does not read as one that was never sent.
 */
async function hookFailed(
    cause: unknown,
    response: Response,
    init: RequestInit,
    url: string,
): Promise<ApiError> {
    const method = (init.method ?? 'GET').toUpperCase()
    const failed = response.ok
        ? undefined
        : (await answerProblem(response.clone(), init)).options
    const secretOperation = holdsSecret(method, url)
    const secret = response.ok && secretOperation
    const body =
        response.ok && !secret ? await response.clone().text() : undefined

    return new ApiError(
        `The onResponse hook failed after the API answered HTTP ${response.status}.` +
            // What the hook raised saw the answer, or a call that reads it: its class is all that is kept.
            (secretOperation
                ? ` It raised ${(cause as Error | undefined)?.constructor?.name ?? typeof cause}.`
                : '') +
            (secret ? BODY_LEFT_OUT : ''),
        {
            body,
            status: response.status,
            requestId: response.headers.get('X-Request-Id') ?? undefined,
            headers: response.headers,
            idempotencyKey:
                new Headers(init.headers).get('Idempotency-Key') ?? undefined,
            outcomeUnknown: true,
            ...failed,
            code: failed?.code ?? 'on_response_failed',
            cause: secretOperation ? undefined : cause,
        },
    )
}

/**
 * `fetch` with the User-Agent, the call's timeout and signal over the whole answer, and the `onResponse` hooks. One send per call:
 * the SDK never retries, never backs off and never waits for a `Retry-After`; the caller reads the error (`status`, `retryAfter`,
 * `idempotencyKey`, ...) and decides.
 */
function sendingFetch(
    ownFetch: boolean,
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

        if (!inBrowser()) {
            headers.set('User-Agent', userAgent)
        }

        // Called on the options, where it may be a method.
        const provider =
            options.tokenProvider === undefined
                ? undefined
                : () => options.tokenProvider!()
        const authorize =
            provider === undefined
                ? undefined
                : async (signal: AbortSignal) => {
                      headers.set(
                          'Authorization',
                          `Bearer ${await currentToken(provider, signal)}`,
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
            ownFetch,
            authorize,
        )

        const key = headers.get('Idempotency-Key')

        if (key !== null) {
            sentKeys.set(response, key)
        }

        try {
            await notify(response, method, String(input), [options, call])
        } catch (cause) {
            // A read and a preview change nothing: what the hook threw is the caller's own.
            if (!WRITES.has(method) || call.preview === true) {
                throw cause
            }

            throw await hookFailed(
                cause,
                response,
                { ...init, headers },
                String(input),
            )
        }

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

        if (!isTimeout(call.timeout)) {
            throw new InvalidArgumentError(TIMEOUT_MESSAGE)
        }

        // The key of the request is already among the headers; the key of the call replaces it. Checked before `Headers` sees it.
        const requestKey = (
            init.headers as Record<string, string> | undefined
        )?.['Idempotency-Key']

        for (const key of [requestKey, call.idempotencyKey]) {
            if (key !== undefined && !SENDABLE_KEY.test(key)) {
                throw new InvalidArgumentError(
                    'The idempotency key may hold only visible ASCII characters and spaces.',
                )
            }
        }

        const headers = new Headers(init.headers)
        const path = url.split('?')[0]
        const api = path.indexOf('/v1/')

        // An empty id would call another route: `.../orders/` is not one order, and the URL parser resolves `.` and `..` away.
        if (
            api !== -1 &&
            path
                .slice(api + 4)
                .split('/')
                .some(segment => ['', '.', '..'].includes(segment))
        ) {
            throw new InvalidArgumentError(
                'An id in the path of this call is empty, "." or "..".',
            )
        }

        // The error names no value: it may be a secret.
        for (const [name, value] of Object.entries(call.headers ?? {})) {
            if (
                !HEADER_NAME.test(name) ||
                UNSENDABLE.test(String(value).replace(HEADER_EDGES, ''))
            ) {
                throw new InvalidArgumentError(
                    'A header of this call cannot be sent: its name must be an HTTP token and its value printable ASCII.',
                )
            }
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

        // `Headers` trims a value, so a key of only spaces would go out empty: it is no key.
        const key = call.idempotencyKey?.trim()

        if (key !== undefined && key !== '') {
            headers.set('Idempotency-Key', key)
        } else if (!headers.get('Idempotency-Key')) {
            headers.set('Idempotency-Key', crypto.randomUUID())
        }

        return { url, init: { ...init, body, headers } }
    },
}

/**
 * A successful answer whose body is not a JSON object (a captive portal, a proxy page, `null`) raises the SDK's own error, not a
 * `SyntaxError` and not a value that is no answer.
 */
function readable(
    response: Response,
    init: RequestInit,
    url: string,
): Response {
    const text = response.text.bind(response)
    const write = WRITES.has((init.method ?? 'GET').toUpperCase())
    const key = new Headers(init.headers).get('Idempotency-Key') ?? undefined

    // The runtime reads this copy, so what was noted about the answer is noted on it too.
    if (key !== undefined) {
        sentKeys.set(response, key)
    }

    if (holdsSecret((init.method ?? 'GET').toUpperCase(), url)) {
        keepNoBody(response)
    }

    const unreadable = (message: string) =>
        unexpectedAnswer(response, message, {
            idempotencyKey: write ? key : undefined,
            outcomeUnknown: write && callOptions(init).preview !== true,
        })

    response.json = async () => {
        // A body cut short by the timeout or the caller stays that error.
        const body = await text()
        let value: unknown

        keepBody(response, body)

        try {
            value = JSON.parse(body)
        } catch {
            // The parser's own error quotes the body, so it is not the cause.
            throw unreadable('The API answered something other than JSON.')
        }

        // Every answer of the API is an object.
        if (
            typeof value !== 'object' ||
            value === null ||
            Array.isArray(value)
        ) {
            throw unreadable('The API answered something other than an object.')
        }

        return value
    }

    return response
}

/**
 * The members of an error answer that have the type the API gives them. Another is left out and the rest stay: the generated
 * converter would raise on it, and the caller would lose the error's `idempotencyKey` and `outcomeUnknown`.
 */
function membersOf(json: unknown): Record<string, unknown> {
    if (typeof json !== 'object' || json === null || Array.isArray(json)) {
        return {}
    }

    const members: Record<string, unknown> = { ...json }

    for (const name of ['title', 'detail', 'code', 'request_id', 'message']) {
        if (typeof members[name] !== 'string') {
            delete members[name]
        }
    }

    for (const [name, type] of [
        ['errors', 'object'],
        ['required_scopes', 'string'],
    ] as const) {
        const list = members[name]

        if (Array.isArray(list)) {
            members[name] = list.filter(
                entry => entry !== null && typeof entry === type,
            )
        } else {
            delete members[name]
        }
    }

    return members
}

/** What an answer that is not a success says: the message and the fields of its {@link ApiError}. */
async function answerProblem(response: Response, init: RequestInit) {
    const body = await response.text()
    let json: unknown

    try {
        json = JSON.parse(body)
    } catch {
        json = undefined
    }

    const members = membersOf(json)
    const text = (name: string) => members[name] as string | undefined
    const problem =
        typeof json === 'object' && json !== null && instanceOfProblem(json)
            ? ProblemFromJSON(members)
            : undefined
    const method = (init.method ?? 'GET').toUpperCase()

    return {
        message:
            text('detail') ||
            text('title') ||
            text('message') ||
            response.statusText ||
            `HTTP ${response.status}`,
        options: {
            status: response.status,
            code: text('code'),
            problem,
            body,
            requestId:
                text('request_id') ??
                response.headers.get('X-Request-Id') ??
                undefined,
            retryAfter: retryAfterSeconds(response.headers.get('Retry-After')),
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
                unread: unread(response.headers, json),
            }),
        },
    }
}

const problems: Middleware = {
    async post({ response, init, url }) {
        if (response.ok) {
            return readable(response, init, url)
        }

        const { message, options } = await answerProblem(response, init)

        throw errorFor(response.status, message, options)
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
    return build(options)
}

/**
 * {@link createClient}, with what `fromEnv` read from the environment. The options are never copied: a copy drops what a class has
 * on its prototype, its `fetch` and `baseUrl` among them.
 */
function build(
    options: ClientOptions,
    envBaseUrl?: string,
    envGatewayUrl?: string,
): ClientInterface {
    // Read once: whether the `fetch` is the caller's decides what an order without an answer is reported as.
    const ownFetch = options.fetch !== undefined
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
        (token === undefined || token.trim() === '')
    ) {
        throw new ConfigurationError(
            'TradersPost needs an API token: pass { token } or { tokenProvider }, or set the TRADERSPOST_TOKEN environment variable.',
        )
    }

    if (
        UNSENDABLE.test((options.userAgentSuffix ?? '').replace(HEADER_END, ''))
    ) {
        throw new ConfigurationError(
            'The userAgentSuffix holds a line break, a control character or a character outside ASCII, so it cannot be sent.',
        )
    }

    if (token !== undefined && UNSENDABLE.test(token.replace(HEADER_END, ''))) {
        throw new ConfigurationError(
            'The API token holds a line break, a control character or a character outside ASCII, so it cannot be sent.',
        )
    }

    const baseUrl = options.baseUrl ?? envBaseUrl ?? DEFAULT_BASE_URL
    const gatewayUrl = options.gatewayUrl ?? envGatewayUrl

    if (!isHttpUrl(baseUrl)) {
        throw new ConfigurationError(
            'The base URL must start with http:// or https://, name a host and hold no user information, query or fragment.',
        )
    }

    if (gatewayUrl !== undefined) {
        parseGatewayUrl(gatewayUrl)
    }

    if (!isTimeout(options.timeout)) {
        throw new ConfigurationError(TIMEOUT_MESSAGE)
    }

    const base = options.fetch ?? globalThis.fetch

    if (typeof base !== 'function') {
        throw new ConfigurationError(
            'There is no global fetch in this runtime: pass { fetch } to createClient.',
        )
    }

    const resources = operations(
        new Configuration({
            basePath: baseUrl.replace(/\/$/, ''),
            // A function, so that printing or inspecting the client never shows the token. With a provider, the fetch sets the header.
            ...(token === undefined ? {} : { accessToken: () => token }),
            fetchApi: sendingFetch(ownFetch, options, base.bind(globalThis)),
            middleware: [idempotency, problems],
        }),
    )

    const { getWebhook, rotateWebhook } = resources.strategies
    const { open } = resources.streaming

    // The answers that hold a secret: an inspected one must not show it in a log.
    resources.strategies.getWebhook = async (...args) =>
        masked(await getWebhook(...args), 'url')
    resources.strategies.rotateWebhook = async (...args) =>
        masked(await rotateWebhook(...args), 'url')
    resources.streaming.open = async (...args) => {
        const session = await open(...args)

        for (const endpoint of Object.values(session.endpoints ?? {})) {
            if (endpoint) {
                masked(endpoint, 'ticket')
            }
        }

        return session
    }

    return {
        ...(Object.fromEntries(
            Object.entries(resources).map(([name, group]) => [
                name,
                refusing(group),
            ]),
        ) as typeof resources),
        stream: (streamOptions?: StreamOptions) =>
            createStream(
                signal => resources.streaming.open(undefined, { signal }),
                streamOptions ?? {},
                gatewayUrl,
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
        // `createClient` reads `TRADERSPOST_TOKEN` itself.
        return build(
            options,
            environment('TRADERSPOST_BASE_URL'),
            environment('TRADERSPOST_GATEWAY_URL'),
        )
    },
}
