import type { Problem } from '../generated/src/models/Problem'
import type { FieldError } from '../generated/src/models/FieldError'

export interface TradersPostErrorOptions {
    status?: number | undefined
    code?: string | undefined
    problem?: Problem | undefined
    requestId?: string | undefined
    retryAfter?: number | undefined
    headers?: Headers | undefined
    cause?: unknown
}

/**
 * The root of every error this SDK raises: `catch (error) { if (error instanceof TradersPostError) ... }`.
 *
 * An answer of the API carries its `status`, the `code` of the problem (`not_found`, `validation_failed`, `rate_limited`: stable,
 * switch on it, not on the message), the parsed `problem`, the `requestId` to quote to support and `retryAfter` in seconds. A call
 * that got no answer at all is an {@link APIConnectionError}. The message is the problem's `detail`; it never holds the response.
 */
export class TradersPostError extends Error {
    /** The HTTP status; undefined when there was no answer. */
    readonly status?: number
    /** The problem `code` of the answer, e.g. `not_found`. */
    readonly code?: string
    /** The `application/problem+json` body of the answer, parsed. */
    readonly problem?: Problem
    /** The id of the request (`X-Request-Id`), for a support request. */
    readonly requestId?: string
    /** The seconds the API asks to wait before trying again (`Retry-After`). */
    readonly retryAfter?: number
    /** The headers of the answer. */
    readonly headers?: Headers

    constructor(message: string, options: TradersPostErrorOptions = {}) {
        super(message, { cause: options.cause })
        this.name = new.target.name
        this.status = options.status
        this.code = options.code
        this.problem = options.problem
        this.requestId = options.requestId
        this.retryAfter = options.retryAfter
        this.headers = options.headers
    }

    /** Whether trying the same call again can succeed: no answer, a 429, or a 502, 503 or 504. Writes are safe to retry: they carry an Idempotency-Key. */
    get retryable(): boolean {
        return (
            this.status === undefined ||
            this.status === 429 ||
            this.status === 502 ||
            this.status === 503 ||
            this.status === 504
        )
    }
}

/** 401: the token is missing, wrong, expired or revoked. */
export class AuthenticationError extends TradersPostError {}

/** 403 (the token lacks a scope, or the account may not do this) and 402 (the plan does not include it). */
export class PermissionDeniedError extends TradersPostError {}

/** 404: there is no such thing, or it is not yours. */
export class NotFoundError extends TradersPostError {}

/** 409: the call conflicts with the state, or its Idempotency-Key is in use by a call still running (`idempotency_in_progress`) or was kept after a failure that may have been applied. */
export class ConflictError extends TradersPostError {}

/** 422: the request was not valid. `errors` names each field and what is wrong with it; it is empty when the problem is the request as a whole, e.g. an Idempotency-Key reused for a different request (`idempotency_key_reused`): switch on `code`. */
export class ValidationError extends TradersPostError {
    readonly errors: FieldError[]

    constructor(message: string, options: TradersPostErrorOptions = {}) {
        super(message, options)
        this.errors = (options.problem?.errors ?? []).filter(
            (entry): entry is FieldError =>
                'field' in entry && 'message' in entry,
        )
    }
}

/** 429: too many requests; `retryAfter` says when to try again. */
export class RateLimitError extends TradersPostError {}

/** 5xx: the API failed. */
export class ServerError extends TradersPostError {}

/** There was no answer: the connection failed before one came. */
export class APIConnectionError extends TradersPostError {}

/** There was no answer in time (the `timeout` option). */
export class APITimeoutError extends APIConnectionError {}

/** The error for an answer of `status`. */
export function errorFor(
    status: number,
    message: string,
    options: TradersPostErrorOptions,
): TradersPostError {
    if (status === 401) return new AuthenticationError(message, options)
    if (status === 402 || status === 403)
        return new PermissionDeniedError(message, options)
    if (status === 404) return new NotFoundError(message, options)
    if (status === 409) return new ConflictError(message, options)
    if (status === 422) return new ValidationError(message, options)
    if (status === 429) return new RateLimitError(message, options)
    if (status >= 500) return new ServerError(message, options)

    return new TradersPostError(message, options)
}
