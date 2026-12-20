import {
    ProblemFromJSON,
    instanceOfProblem,
} from '../generated/src/models/Problem'
import { Configuration, type Middleware } from '../generated/src/runtime'
import { APIConnectionError, APITimeoutError, errorFor } from './errors'
import { callOptions, withoutCall, type ResponseInfo } from './internal'
import { VERSION } from './version'
import operations, { type TradersPostClient } from './operations.gen'
import { createStream, type StreamOptions } from './stream'

export interface ClientOptions {
    /** A personal API token or an OAuth access token. Default: the environment variable `TRADERSPOST_TOKEN` (Node.js and other runtimes with `process.env`). */
    token?: string | undefined
    /**
     * Default: the environment variable `TRADERSPOST_BASE_URL`, else `https://api.traderspost.io`, which is production: a script
     * that trades there trades with real accounts. Point development and tests elsewhere with the variable.
     */
    baseUrl?: string | undefined
    /** Milliseconds to wait for a response to start, for each attempt. Default 30000; 0 waits forever. */
    timeout?: number | undefined
    /** How many times a call is tried again (see the README: writes are retried only where nothing can have been applied). Default 2; 0 turns retries off. */
    maxRetries?: number | undefined
    /** The `fetch` to use (undici's `fetch` with a proxy agent, a test double, ...). Default: the global one. */
    fetch?: typeof fetch | undefined
    /** Appended to the User-Agent header, e.g. `my-app/1.2`. */
    userAgentSuffix?: string | undefined
    /** Called with the answer of every call, success or failure, after the retries: rate limit headers, `replayed`, request id. */
    onResponse?: ((info: ResponseInfo) => void) | undefined
}

/** Seams for the tests of this package; not part of the API. @internal */
export interface Internals {
    sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>
    random?: () => number
}

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const READ_RETRIED = new Set([429, 502, 503, 504])
/** Error codes of a connection that failed before the request was written: nothing can have been applied. */
const BEFORE_SEND = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'UND_ERR_CONNECT_TIMEOUT',
])
const DEFAULT_BASE_URL = 'https://api.traderspost.io'
const DEFAULT_TIMEOUT = 30_000
const DEFAULT_MAX_RETRIES = 2
/** A Retry-After longer than this is not waited for: the caller gets the answer, with `retryAfter` on it. */
const LONGEST_WAIT = 60_000

function environment(name: string): string | undefined {
    return typeof process !== 'undefined'
        ? process.env?.[name] || undefined
        : undefined
}

/** The stream options, with `TRADERSPOST_GATEWAY_URL` as the default gateway. */
export function withGateway(options: StreamOptions | undefined): StreamOptions {
    const gatewayUrl =
        options?.gatewayUrl ?? environment('TRADERSPOST_GATEWAY_URL')

    return gatewayUrl === undefined
        ? (options ?? {})
        : { ...options, gatewayUrl }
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

function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason)
            return
        }

        const done = () => {
            signal?.removeEventListener('abort', aborted)
            resolve()
        }
        const timer = setTimeout(done, milliseconds)
        const aborted = () => {
            clearTimeout(timer)
            reject(signal?.reason)
        }

        signal?.addEventListener('abort', aborted, { once: true })
    })
}

/** The seconds a `Retry-After` header (delay-seconds or an HTTP date) asks for. */
function retryAfterSeconds(response: Response): number | undefined {
    const header = response.headers.get('Retry-After')

    if (header === null) {
        return undefined
    }

    const seconds = Number(header)

    if (header.trim() !== '' && !Number.isNaN(seconds)) {
        return Math.max(seconds, 0)
    }

    const date = Date.parse(header)

    return Number.isNaN(date)
        ? undefined
        : Math.max((date - Date.now()) / 1000, 0)
}

/** How long to wait before attempt `attempt + 1`: what Retry-After asks, else exponential backoff with jitter; undefined when the wait is too long. */
function delay(
    response: Response | undefined,
    attempt: number,
    random: () => number,
): number | undefined {
    const asked =
        response === undefined ? undefined : retryAfterSeconds(response)

    if (asked !== undefined) {
        return asked * 1000 > LONGEST_WAIT ? undefined : asked * 1000
    }

    return Math.min(500 * 2 ** attempt, 8000) * (0.5 + random() / 2)
}

/** Whether a failed connection never got as far as sending the request (refused, DNS, TLS), by the codes along the error's causes. */
function failedBeforeSend(error: unknown): boolean {
    for (let cause = error; cause instanceof Error; cause = cause.cause) {
        const code = (cause as { code?: unknown }).code

        if (
            typeof code === 'string' &&
            (BEFORE_SEND.has(code) ||
                /^(CERT_|ERR_TLS|ERR_SSL|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED)/.test(
                    code,
                ))
        ) {
            return true
        }
    }

    return false
}

/** Whether a write may be tried again after this answer: a 429, or a 503 that carries Retry-After and does not say the outcome is unknown or the key kept. */
async function writeMayRepeat(response: Response): Promise<boolean> {
    if (response.status === 429) {
        return true
    }

    if (
        response.status !== 503 ||
        response.headers.get('Retry-After') === null ||
        response.headers.get('Idempotency-Key-Kept')?.toLowerCase() === 'true'
    ) {
        return false
    }

    try {
        const body = (await response.clone().json()) as {
            outcome_unknown?: unknown
        }

        return body.outcome_unknown !== true
    } catch {
        return true
    }
}

function notify(
    response: Response,
    method: string,
    url: string,
    attempts: number,
    hooks: (((info: ResponseInfo) => void) | undefined)[],
): void {
    const info: ResponseInfo = {
        method,
        url,
        status: response.status,
        headers: response.headers,
        requestId: response.headers.get('X-Request-Id') ?? undefined,
        replayed: response.headers.get('Idempotent-Replayed') === 'true',
        attempts,
    }

    for (const hook of hooks) {
        hook?.(info)
    }
}

/** One try: `base` with the call's timeout and signal; failures are APIConnectionError or APITimeoutError, an abort by the caller is left as it is. */
async function once(
    base: typeof fetch,
    input: Parameters<typeof fetch>[0],
    init: RequestInit,
    caller: AbortSignal | undefined,
    timeout: number,
): Promise<Response> {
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
            ? setTimeout(() => {
                  timedOut = true
                  controller.abort()
              }, timeout)
            : undefined

    try {
        return await base(input, { ...init, signal: controller.signal })
    } catch (cause) {
        if (caller?.aborted) {
            throw cause
        }

        throw timedOut
            ? new APITimeoutError(
                  `The request timed out after ${timeout} ms.`,
                  { cause },
              )
            : new APIConnectionError(
                  `The TradersPost API could not be reached: ${reason(cause)}`,
                  { cause },
              )
    } finally {
        clearTimeout(timer)
        caller?.removeEventListener('abort', abort)
    }
}

/**
 * `fetch` with an Idempotency-Key on every write, kept across the retries of the call, and the retries themselves, up to
 * `maxRetries`, waiting what Retry-After asks or backing off exponentially with jitter. A read is retried after a 429, 502, 503 or
 * 504 and any connection failure. A write that may reach a broker (order create and modify, position close and close all) is retried only after a 429 and after a connection that failed before the request was sent. Any other write is retried only where nothing can have been applied: after a 429, after a 503 that
 * carries Retry-After and does not say `outcome_unknown` or `Idempotency-Key-Kept: true`, and after a connection that failed before
 * the request was sent. A missed order is better than a duplicate one.
 */
function retryingFetch(
    options: ClientOptions,
    base: typeof fetch,
    internals: Internals,
): typeof fetch {
    const wait = internals.sleep ?? sleep
    const random = internals.random ?? Math.random
    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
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

        if (WRITES.has(method) && !headers.has('Idempotency-Key')) {
            headers.set('Idempotency-Key', crypto.randomUUID())
        }

        headers.set('User-Agent', userAgent)

        const request = { ...withoutCall(init), headers }
        const timeout = call.timeout ?? options.timeout ?? DEFAULT_TIMEOUT

        for (let attempt = 0; ; attempt++) {
            let response: Response | undefined
            let failure: unknown

            try {
                response = await once(
                    base,
                    input,
                    request,
                    call.signal,
                    timeout,
                )
            } catch (error) {
                failure = error
            }

            const write = WRITES.has(method)
            let retry = false

            if (attempt < maxRetries && response !== undefined) {
                retry = write
                    ? call.brokerWrite === true
                        ? response.status === 429
                        : await writeMayRepeat(response)
                    : READ_RETRIED.has(response.status)
            } else if (
                attempt < maxRetries &&
                failure instanceof APIConnectionError
            ) {
                retry = write ? failedBeforeSend(failure) : true
            }

            const pause = retry ? delay(response, attempt, random) : undefined

            if (pause === undefined) {
                if (failure !== undefined) {
                    throw failure
                }

                notify(
                    response as Response,
                    method,
                    String(input),
                    attempt + 1,
                    [options.onResponse, call.onResponse],
                )

                return response as Response
            }

            await response?.body?.cancel().catch(() => undefined)
            await wait(pause, call.signal)
        }
    }
}

const problems: Middleware = {
    async post({ response }) {
        if (response.ok) {
            return
        }

        let json: unknown

        try {
            json = await response.json()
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
                requestId:
                    problem?.requestId ??
                    response.headers.get('X-Request-Id') ??
                    undefined,
                retryAfter: retryAfterSeconds(response),
                headers: response.headers,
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
 *
 * @throws TypeError when there is no token, in `options.token` or in `TRADERSPOST_TOKEN`.
 */
export function createClient(options: ClientOptions = {}): TradersPostClient {
    return buildClient(options, {})
}

/** @internal */
export function buildClient(
    options: ClientOptions,
    internals: Internals,
): TradersPostClient {
    const token = options.token ?? environment('TRADERSPOST_TOKEN')

    if (token === undefined || token === '') {
        throw new TypeError(
            'TradersPost needs an API token: pass { token } or set the TRADERSPOST_TOKEN environment variable.',
        )
    }

    const base = options.fetch ?? globalThis.fetch

    if (typeof base !== 'function') {
        throw new TypeError(
            'There is no global fetch in this runtime: pass { fetch } to createClient.',
        )
    }

    const resources = operations(
        new Configuration({
            basePath: (
                options.baseUrl ??
                environment('TRADERSPOST_BASE_URL') ??
                DEFAULT_BASE_URL
            ).replace(/\/$/, ''),
            accessToken: token,
            fetchApi: retryingFetch(options, base.bind(globalThis), internals),
            middleware: [problems],
        }),
    )

    return {
        ...resources,
        stream: (streamOptions?: StreamOptions) =>
            createStream(
                signal => resources.streaming.open(undefined, { signal }),
                withGateway(streamOptions),
            ),
    }
}
