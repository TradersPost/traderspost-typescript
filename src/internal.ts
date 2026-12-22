import type { ApiResponse } from '../generated/src/runtime'
import { ApiError } from './errors'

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
    /** Milliseconds to wait for the whole answer (start and body), of this call; the client's `timeout` when omitted. */
    timeout?: number | undefined
    /**
     * Writes only: the `Idempotency-Key` of this call, instead of the one the SDK makes (and instead of the `idempotencyKey` of the
     * request). A read and a preview carry no key: the option does not exist on them, and a script that passes one anyway gets an
     * `InvalidArgumentError` before anything is sent.
     */
    idempotencyKey?: string | undefined
    /**
     * Extra request headers for this call, a trace id for example. `Authorization`, `Content-Type`, `Accept`, `User-Agent` and
     * `Idempotency-Key` belong to the SDK (use `idempotencyKey`): passing one is an `InvalidArgumentError` before anything is sent.
     */
    headers?: Record<string, string> | undefined
    /** Called with the answer of this call, success or failure (after the client's own `onResponse`). */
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

    try {
        const json = (await response.raw.json()) as { dry_run?: unknown }

        if (json.dry_run === dryRun) {
            const value = member(json)

            if (value !== null && value !== undefined) {
                return value
            }
        }
    } catch (error) {
        cause = error
    }

    const idempotencyKey = sentKeys.get(response.raw)

    throw new ApiError(`The API answered something other than ${wanted}.`, {
        cause,
        status: response.raw.status,
        code: 'unexpected_response',
        idempotencyKey,
        outcomeUnknown: idempotencyKey !== undefined,
    })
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
        const answer = await page(cursor)

        yield* answer.data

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
