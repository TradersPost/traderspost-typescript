import { RequiredError, type ApiResponse } from '../generated/src/runtime'
import {
    ApiError,
    InvalidArgumentError,
    TradersPostError,
    type ApiErrorOptions,
} from './errors'

/**
 * A request as a caller may write it: under `exactOptionalPropertyTypes` too, an optional property accepts `undefined` (and is then
 * left out of the request), all the way down.
 */
export type Loose<T> = T extends (infer U)[]
    ? Loose<U>[]
    : T extends Date | Blob | ((...args: never[]) => unknown)
      ? T
      : T extends object
        ? {
              [K in keyof T]: {} extends Pick<T, K>
                  ? Loose<T[K]> | undefined
                  : Loose<T[K]>
          }
        : T

/** The lists the API reads as one comma separated string; a caller may pass an array. */
export type Lists<T> = {
    [K in keyof T]: K extends 'symbols' | 'assetClasses'
        ? string | string[] | undefined
        : T[K]
}

/** The request with its list properties joined with commas. @internal */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function csv(request: object): any {
    const joined: Record<string, unknown> = { ...request }

    for (const name of ['symbols', 'assetClasses']) {
        const value = joined[name]

        if (Array.isArray(value)) {
            joined[name] = value.join(',')
        }
    }

    return joined
}

/**
 * The generated classes refuse a missing or null id or body with an error of their own, before anything is sent: the SDK raises its
 * InvalidArgumentError instead, so `instanceof TradersPostError` holds. Any other error is returned as it is. @internal
 */
export function refusal(error: unknown): unknown {
    return error instanceof RequiredError
        ? new InvalidArgumentError(error.message, { cause: error })
        : error
}

/**
 * A plain copy of an object the caller gave, for where it is spread: a spread alone drops what a class has on its prototype, what
 * is inherited and what is not enumerable, and with that an idempotency key or the filter of a cancel. A function stays a method
 * of the caller's object (a hook may use `this`), except `fetch` and `webSocket`, which are not methods. Anything else is
 * returned as it is. @internal
 */
export function flattened<T>(value: T): T {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return value
    }

    const copy: Record<string, unknown> = {}

    for (
        let from: object | null = value;
        from !== null && from !== Object.prototype;
        from = Object.getPrototypeOf(from) as object | null
    ) {
        for (const name of Object.getOwnPropertyNames(from)) {
            if (name !== 'constructor' && !(name in copy)) {
                // Read from the object itself, so that a getter sees its own private fields.
                const member = (value as Record<string, unknown>)[name]

                copy[name] =
                    typeof member === 'function' &&
                    name !== 'fetch' &&
                    name !== 'webSocket'
                        ? member.bind(value)
                        : member
            }
        }
    }

    return copy as T
}

/** What narrows a cancel or a close: the generated classes leave a null one out, as if it was not given. */
const NARROWING = ['mode', 'symbols', 'assetClasses', 'assetClass']

/** The arguments {@link flattened}; a write refuses a filter that is null, which would widen it, to every order at worst. */
function givenArguments(method: string, args: unknown[]): unknown[] {
    const given = args.map(flattened)

    if (!/^(get|list)/.test(method)) {
        const request = given[0] as Record<string, unknown> | null | undefined

        for (const name of NARROWING) {
            if (request?.[name] === null) {
                throw new InvalidArgumentError(
                    `${name} must not be null: leave it out to not filter by it. Nothing was sent.`,
                )
            }
        }
    }

    return given
}

/**
 * The methods of a group, taking their requests and options {@link flattened}, their promises rejecting with {@link refusal}; an
 * iterator of pages does it in {@link paginate}. @internal
 */
export function refusing<T extends object>(group: T): T {
    return Object.fromEntries(
        Object.entries(group).map(([name, method]) => [
            name,
            (...args: unknown[]) => {
                let given: unknown[]

                try {
                    given = givenArguments(name, args)
                } catch (error) {
                    // What a method answers is always awaited or iterated, so the failure belongs there.
                    return /^list\w*All$/.test(name)
                        ? // eslint-disable-next-line require-yield
                          (async function* () {
                              throw error
                          })()
                        : Promise.reject(error)
                }

                const result = (method as (...a: unknown[]) => unknown)(
                    ...given,
                )

                return result instanceof Promise
                    ? result.catch((error: unknown) => {
                          throw refusal(error)
                      })
                    : result
            },
        ]),
    ) as T
}

/** What the client knows of an answer once the call is over; see `onResponse`. */
export interface ResponseInfo {
    method: string
    url: string
    status: number
    /** The headers of the answer: `RateLimit-Remaining`, `Idempotency-Key-Kept`, ... */
    headers: Headers
    /** `X-Request-Id`. */
    requestId?: string
    /** Whether the API answered a repeat of an earlier call with that call's saved answer (`Idempotent-Replayed: true`). */
    replayed: boolean
}

/** What one call can override. */
export interface RequestOptions {
    /** Abandons the call, also while the body of the answer is being read, when aborted: `AbortSignal.timeout(5000)`, or the signal of a request being cancelled. */
    signal?: AbortSignal | undefined
    /** Milliseconds to wait for the whole call (token provider, start and body), of this call; the client's `timeout` when omitted. */
    timeout?: number | undefined
    /**
     * Writes only: the `Idempotency-Key` of this call, instead of the one the SDK makes (and instead of the `idempotencyKey` of the
     * request). A read and a preview carry no key: the option does not exist on them, and a script that passes one anyway gets an
     * `InvalidArgumentError` before anything is sent. A repeated key answers the first call's result, except of
     * `strategies.rotateWebhook`: the URL is not kept, so the repeat is an `ApiError` with the code `secret_not_replayed`, as is
     * any rotation answered without a URL.
     */
    idempotencyKey?: string | undefined
    /**
     * Extra request headers for this call, a trace id for example. `Authorization`, `Content-Type`, `Accept`, `User-Agent` and
     * `Idempotency-Key` belong to the SDK (use `idempotencyKey`): passing one is an `InvalidArgumentError` before anything is sent.
     */
    headers?: Record<string, string> | undefined
    /** Called with the answer of this call, success or failure (after the client's own `onResponse`). An `async` one is awaited. */
    onResponse?: ((info: ResponseInfo) => void) | undefined
}

/** What one call of a read or of a preview can override: {@link RequestOptions} without the idempotency key, which neither carries. */
export type KeylessRequestOptions = Omit<RequestOptions, 'idempotencyKey'>

/**
 * What a call is, for the SDK: `'broker'` is a write that may reach a broker (an order or position write); `'preview'` and
 * `'brokerPreview'` are the dry runs of a write and of such a write, which carry no idempotency key.
 */
export type CallKind = 'call' | 'broker' | 'preview' | 'brokerPreview'

/** What the SDK owns in a request and a call's `headers` cannot set. @internal */
export const PROTECTED_HEADERS = new Set([
    'authorization',
    'content-type',
    'accept',
    'user-agent',
    'idempotency-key',
])

const CALL = Symbol('traderspost.call')

interface Call extends RequestOptions {
    brokerWrite?: boolean
    preview?: boolean
}

/** The `RequestInit` the generated classes pass on to the client's fetch, which reads the per-call options back. @internal */
export function callInit(
    options?: RequestOptions,
    kind: CallKind = 'call',
): RequestInit {
    return {
        signal: options?.signal,
        [CALL]: {
            ...options,
            brokerWrite: kind === 'broker' || kind === 'brokerPreview',
            preview: kind === 'preview' || kind === 'brokerPreview',
        },
    } as RequestInit
}

/** @internal */
export function callOptions(init: RequestInit | undefined): Call {
    return (init as { [CALL]?: Call } | undefined)?.[CALL] ?? {}
}

/** The init without the per-call options, which are no business of `fetch`. @internal */
export function withoutCall(init: RequestInit | undefined): RequestInit {
    const clean = { ...init } as { [CALL]?: RequestOptions }

    delete clean[CALL]

    return clean as RequestInit
}

/** The `Idempotency-Key` each answer's request was sent with, for an error about reading the answer. @internal */
export const sentKeys = new WeakMap<Response, string>()

/**
 * The operations whose successful answer holds a secret (a stream ticket, a webhook URL): no error keeps that answer's body. The
 * OAuth answers, which hold tokens, are the business of the OAuth helpers. @internal
 */
export function holdsSecret(method: string, url: string): boolean {
    return (
        (method === 'POST' && /\/v1\/streaming\/sessions(\?|$)/.test(url)) ||
        (method === 'GET' &&
            /\/v1\/strategies\/[^/?]+\/webhook(\?|$)/.test(url)) ||
        (method === 'POST' &&
            /\/v1\/strategies\/[^/?]+\/rotate-webhook(\?|$)/.test(url))
    )
}

/** What an error keeps of a successful answer, noted when the answer was read. */
const answerBodies = new WeakMap<Response, string>()
const secretAnswers = new WeakSet<Response>()

/** Notes the body of a successful answer for an error about it, unless it holds a secret. @internal */
export function keepBody(response: Response, body: string): void {
    if (!secretAnswers.has(response)) {
        answerBodies.set(response, body)
    }
}

/** Marks `response` as the answer of an operation that {@link holdsSecret}. @internal */
export function keepNoBody(response: Response): void {
    secretAnswers.add(response)
}

/** The end of an error message that says why it has no body. @internal */
export const BODY_LEFT_OUT =
    ' The body was left out, because it holds a secret.'

/** The error for a successful answer of the API that is not what it should be: its body unless it holds a secret. @internal */
export function unexpectedAnswer(
    response: Response,
    message: string,
    options: ApiErrorOptions = {},
): ApiError {
    const secret = secretAnswers.has(response)

    return new ApiError(secret ? message + BODY_LEFT_OUT : message, {
        status: response.status,
        code: 'unexpected_response',
        requestId: response.headers.get('X-Request-Id') ?? undefined,
        headers: response.headers,
        ...options,
        // A cause could quote the answer, and the answer a secret.
        cause: secret ? undefined : options.cause,
        body: answerBodies.get(response),
    })
}

/**
 * The value of an answer. One that the generated models cannot read is the SDK's own error, not their `TypeError`. A write sent
 * with a key may have been applied then: its outcome is unknown. @internal
 */
export async function decoded<T>(response: ApiResponse<T>): Promise<T> {
    try {
        return await response.value()
    } catch (cause) {
        if (cause instanceof TradersPostError) {
            throw cause
        }

        const idempotencyKey = sentKeys.get(response.raw)

        throw unexpectedAnswer(
            response.raw,
            'The API answered something the SDK cannot read.',
            {
                cause,
                idempotencyKey,
                outcomeUnknown: idempotencyKey !== undefined,
            },
        )
    }
}

/**
 * The `wanted` member of an answer whose `dry_run` is `dryRun`; an answer that is not that, or cannot be read at all, is an
 * ApiError. A write sent with a key may have been applied then: its outcome is unknown.
 */
async function read<T>(
    response: ApiResponse<unknown>,
    dryRun: boolean,
    wanted: string,
    member: (json: unknown) => T,
): Promise<T> {
    let cause: unknown
    let withheld = false
    let rotated = false

    try {
        const json = (await response.raw.json()) as {
            dry_run?: unknown
            result?: unknown
        }
        // The one write whose answer holds a secret, so an answer without it can never be a success.
        withheld =
            !dryRun &&
            json.dry_run !== true &&
            secretAnswers.has(response.raw) &&
            !hasUrl(json.result)
        rotated =
            withheld &&
            (response.raw.headers.get('Idempotent-Replayed') === 'true' ||
                (json.result as { replayed?: unknown } | null | undefined)
                    ?.replayed === true)

        if (!withheld && json.dry_run === dryRun) {
            const value = member(json)

            if (value !== null && value !== undefined) {
                return value
            }
        }
    } catch (error) {
        cause = error
    }

    const idempotencyKey = sentKeys.get(response.raw)

    if (withheld) {
        throw new ApiError(
            (rotated
                ? 'The webhook was already rotated, and the answer to a repeated Idempotency-Key leaves out the new URL. '
                : 'The answer to the rotation had no URL. ') +
                'Read it with strategies.getWebhook. Do not rotate again with a new Idempotency-Key: that replaces the URL again.',
            {
                status: response.raw.status,
                code: 'secret_not_replayed',
                requestId:
                    response.raw.headers.get('X-Request-Id') ?? undefined,
                headers: response.raw.headers,
                idempotencyKey,
            },
        )
    }

    // An answer that is not JSON keeps the error it already is.
    if (cause instanceof ApiError) {
        cause = undefined
    }

    throw unexpectedAnswer(
        response.raw,
        `The API answered something other than ${wanted}.`,
        {
            cause,
            idempotencyKey,
            outcomeUnknown: idempotencyKey !== undefined,
        },
    )
}

function hasUrl(result: unknown): boolean {
    const url = (result as { url?: unknown } | null | undefined)?.url

    return typeof url === 'string' && url !== ''
}

/** The result of a write: the answer says `dry_run: false`. @internal */
export async function written<W extends { result: unknown }>(
    response: ApiResponse<unknown>,
    parse: (json: unknown) => W,
): Promise<W['result']> {
    return read(
        response,
        false,
        'the result of the write',
        json => parse(json).result,
    )
}

/** The preview of a write: the answer says `dry_run: true`. @internal */
export async function previewed<P extends { preview: unknown }>(
    response: ApiResponse<unknown>,
    parse: (json: unknown) => P,
): Promise<P['preview']> {
    return read(response, true, 'a preview', json => parse(json).preview)
}

interface Page<T> {
    data: T[]
    pagination: { hasMore: boolean; nextCursor?: string | null }
}

/** Every item of a list, following `nextCursor` until `hasMore` is false; the next page is requested only when the loop asks for it. @internal */
export async function* paginate<T>(
    page: (cursor: string | undefined) => Promise<Page<T>>,
): AsyncGenerator<T, void, undefined> {
    let cursor: string | undefined

    for (;;) {
        let answer: Page<T>

        try {
            answer = await page(cursor)
        } catch (error) {
            throw refusal(error)
        }

        yield* answer.data

        // The generated models pass a page without it through, and reading it would raise a TypeError.
        if (!answer.pagination) {
            throw new ApiError('The API answered a page without pagination.', {
                status: 200,
                code: 'unexpected_response',
            })
        }

        if (!answer.pagination.hasMore || !answer.pagination.nextCursor) {
            return
        }

        // A cursor that did not move would ask for the same page for ever.
        if (answer.pagination.nextCursor === cursor) {
            return
        }

        cursor = answer.pagination.nextCursor
    }
}

/**
 * The body of an answer, read only up to `limit` bytes: undefined, and the rest left unread, when it is longer. A runtime without
 * streaming bodies reads it whole and then checks. @internal
 */
export async function readLimited(
    response: Response,
    limit: number,
    signal?: AbortSignal,
    onCut?: (received: Uint8Array<ArrayBuffer>) => void,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const wait = <T>(work: Promise<T>): Promise<T> =>
        signal === undefined ? work : bounded(work, signal)

    // A custom `fetch` may answer with a body that is not a web stream.
    if (typeof response.body?.getReader !== 'function') {
        const whole = new Uint8Array(await wait(response.arrayBuffer()))

        return whole.byteLength > limit ? undefined : whole
    }

    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    const joined = (): Uint8Array<ArrayBuffer> => {
        const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
        let offset = 0

        for (const chunk of chunks) {
            bytes.set(chunk, offset)
            offset += chunk.byteLength
        }

        return bytes
    }

    for (;;) {
        const { done, value } = await wait(reader.read()).catch(error => {
            // A body that ignores the signal would otherwise stay open.
            reader.cancel().catch(() => undefined)
            onCut?.(joined())

            throw error
        })

        if (done) {
            break
        }

        size += value.byteLength

        if (size > limit) {
            await reader.cancel().catch(() => undefined)

            return undefined
        }

        chunks.push(value)
    }

    return joined()
}

/**
 * `value` with its secret `member` shown as `***` by `console.log` and `util.inspect`. The member itself, and so `JSON.stringify`,
 * stay as they are: a program may have to store it. @internal
 */
export function masked<T extends object>(value: T, member: keyof T): T {
    return Object.defineProperty(
        value,
        Symbol.for('nodejs.util.inspect.custom'),
        {
            configurable: true,
            value: () => ({ ...value, [member]: '***' }),
        },
    )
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
 * `bytes`, the body of `response`, decompressed when `fetch` left it as gzip: Node's does so for `Content-Encoding: identity, gzip`.
 * JSON never starts with the gzip mark, so a body that was decompressed already is left alone. With a `limit`, undefined when the
 * result is longer. @internal
 */
export async function decompressed(
    response: Response,
    bytes: ArrayBuffer | Uint8Array<ArrayBuffer>,
    limit = Infinity,
): Promise<Uint8Array<ArrayBuffer> | ArrayBuffer | undefined> {
    const head =
        bytes instanceof ArrayBuffer
            ? new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength))
            : bytes

    if (
        head[0] !== 0x1f ||
        head[1] !== 0x8b ||
        !/gzip/i.test(response.headers.get('Content-Encoding') ?? '')
    ) {
        return bytes
    }

    const gunzip = new Response(bytes).body!.pipeThrough(
        new DecompressionStream('gzip'),
    )

    return readLimited(new Response(gunzip), limit)
}

/**
 * What an error says of something a caller's own `fetch` raised. That error can quote the request, and with it the token or a
 * secret, and printing an error prints its causes: only its class and its errno code are kept. @internal
 */
export function foreignFailure(raised: unknown): {
    text: string
    cause: Error | undefined
} {
    const name =
        (raised as { constructor?: { name?: string } } | null | undefined)
            ?.constructor?.name ?? typeof raised
    let code: string | undefined

    for (let error = raised; error instanceof Error; error = error.cause) {
        const own = (error as { code?: unknown }).code

        if (typeof own === 'string' && /^[A-Z][A-Z0-9_]*$/.test(own)) {
            code = own
        }
    }

    return code === undefined
        ? { text: `your fetch raised ${name}`, cause: undefined }
        : {
              text: `your fetch raised ${name} (${code})`,
              cause: Object.assign(new Error(code), { code }),
          }
}

/**
 * Lets go of the body of an answer that nobody will read, so it does not hold its connection. A custom `fetch` may answer with a
 * Node stream, which is destroyed, or with something that is no answer at all. @internal
 */
export function discardBody(response: Response): void {
    const body = response?.body as
        | {
              cancel?: () => Promise<void>
              destroy?: () => void
              on?: (event: 'error', listener: () => void) => void
          }
        | null
        | undefined

    if (typeof body?.cancel === 'function') {
        void body.cancel().catch(() => undefined)
    } else {
        // Some streams emit 'error' when destroyed, which ends the process if nobody listens.
        body?.on?.('error', () => undefined)
        body?.destroy?.()
    }
}

/**
 * `work`, or the reason of `signal` when it is aborted first: what ignores the signal, a `fetch`, a body or a token provider of the
 * caller's, is abandoned. What it raises later is swallowed, and what it answers later goes to `abandoned`. @internal
 */
export function bounded<T>(
    work: PromiseLike<T>,
    signal: AbortSignal,
    abandoned?: (value: T) => void,
): Promise<T> {
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason)
        const settled = () => signal.removeEventListener('abort', abort)

        work.then(
            value => {
                settled()

                if (signal.aborted) {
                    // Nobody waits for this promise any more: what `abandoned` threw would end the process.
                    try {
                        abandoned?.(value)
                    } catch {
                        // The value is left behind either way.
                    }
                }

                resolve(value)
            },
            error => {
                settled()
                reject(error)
            },
        )

        if (signal.aborted) {
            abort()
        } else {
            signal.addEventListener('abort', abort, { once: true })
        }
    })
}
