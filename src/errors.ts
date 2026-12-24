import type { Problem } from '../generated/src/models/Problem'
import type { FieldError } from '../generated/src/models/FieldError'

export interface TradersPostErrorOptions {
    cause?: unknown
    /** The `Idempotency-Key` the request was sent with (writes only). */
    idempotencyKey?: string | undefined
    /** Whether repeating the same call is safe; see {@link TradersPostError.retryable}. Default false. */
    retryable?: boolean | undefined
    /** Whether the call may have been applied; see {@link TradersPostError.outcomeUnknown}. Default false. */
    outcomeUnknown?: boolean | undefined
}

export interface ApiErrorOptions extends TradersPostErrorOptions {
    status?: number | undefined
    code?: string | undefined
    problem?: Problem | undefined
    body?: string | undefined
    requestId?: string | undefined
    retryAfter?: number | undefined
    headers?: Headers | undefined
}

/**
 * The root of every error this SDK raises: `catch (error) { if (error instanceof TradersPostError) ... }`.
 *
 * ```
 * TradersPostError
 * |- ApiError                 the API answered: status, headers, problem, body, requestId, retryAfter
 * |  |- BadRequestError (400), ValidationError (422, lists the refused fields)
 * |  |- AuthenticationError (401), PaymentRequiredError (402), PermissionDeniedError (403),
 * |  |  NotFoundError (404), ConflictError (409), RateLimitError (429), ServerError (5xx)
 * |  `- any other status is an ApiError itself
 * |- APIConnectionError       no whole answer (refused, reset, DNS, TLS, cut off); `cause` kept
 * |- APITimeoutError          the deadline passed, for the headers or the body; `cause` kept
 * |- OAuthError               an OAuth endpoint refused, or a redirect is not the answer: code, description, status, retryAfter
 * `- ConfigurationError, InvalidArgumentError   local mistakes, never an answer
 * ```
 *
 * The SDK never retries a call: it raises the error and the caller decides, from `retryable`, `outcomeUnknown`, `retryAfter` and
 * the `idempotencyKey` the request carried.
 */
export class TradersPostError extends Error {
    /** What names this class in every build of the SDK. A class name would not: a bundler may rename it. @internal */
    static readonly brand: string = 'TradersPostError'

    /**
     * `instanceof` by brand, not by identity: the ESM and the CommonJS build, and two installed copies, each hold their own classes,
     * and an error of one is caught by the other. A class of your own that extends one of them is checked as usual.
     */
    static [Symbol.hasInstance](value: unknown): boolean {
        if (!Object.hasOwn(this, 'brand')) {
            return Function.prototype[Symbol.hasInstance].call(this, value)
        }

        if (typeof value !== 'object' || value === null) {
            return false
        }

        for (
            let prototype = Object.getPrototypeOf(value);
            prototype !== null;
            prototype = Object.getPrototypeOf(prototype)
        ) {
            const own = Object.getOwnPropertyDescriptor(
                prototype,
                'constructor',
            )?.value as { brand?: unknown } | undefined

            if (
                own !== undefined &&
                Object.hasOwn(own, 'brand') &&
                own.brand === this.brand
            ) {
                return true
            }
        }

        return false
    }

    /** The `Idempotency-Key` the request was sent with (writes only). */
    readonly idempotencyKey?: string
    readonly #retryable: boolean
    readonly #outcomeUnknown: boolean

    constructor(message: string, options: TradersPostErrorOptions = {}) {
        super(message, { cause: options.cause })
        this.name = new.target.name
        this.idempotencyKey = options.idempotencyKey
        this.#retryable = options.retryable ?? false
        this.#outcomeUnknown = options.outcomeUnknown ?? false
    }

    /**
     * **Advice only: the SDK itself never retries a call, you decide.** Whether sending the same call again is safe: a read that
     * failed or was refused with a 429, 502, 503 or 504, or got no whole answer (a timeout included); a write only where nothing can
     * have been applied (a 429, a 503 with `Retry-After` that does not say `outcome_unknown`, never with `Idempotency-Key-Kept: true`, a
     * connection of the default `fetch` that failed before the request was sent; for an order or position write never a 503). It is
     * **false** for every
     * write whose outcome is unknown and for every answer that repeating cannot change (4xx other than 429).
     *
     * A repeat is a new call with a new `Idempotency-Key`, unless you pass the `idempotencyKey` of this error.
     */
    get retryable(): boolean {
        return this.#retryable
    }

    /**
     * Whether the call **may have been applied**: true only for a write (POST, PUT, PATCH, DELETE) that was sent and got no
     * definitive answer or a status that says so: a timeout or a lost connection after the request was sent, a body that stalled,
     * a bare 502, 503 or 504 (a 503 without `Retry-After`, or with `outcome_unknown`), or a 408; for an order or
     * position write any 5xx and a 408. Never true for a read, for any other 4xx, or for a failure before the request was
     * sent. An answer to a write that says `outcome_unknown: true` or `Idempotency-Key-Kept: true` is believed whatever its status, and a 5xx whose compressed body could not be unpacked is unknown for any write; a preview is never unknown. It is never true
     * together with `retryable`.
     * A write answered 409 `idempotency_in_progress` (its key is in progress or kept), or 409 with no code that can be read,
     * is unknown too: that answer does not say whether the first call was applied.
     *
     * When it is true the call may have been applied: read the state, or repeat it with the same idempotency key (`idempotencyKey`
     * of this error); never repeat it with a new key.
     *
     * It speaks about API writes, not {@link OAuth.exchange} or {@link OAuth.refresh}: after any abort, timeout, connection error
     * or unusable answer (`bad_response`) of those, treat the code or the refresh token as spent, whatever this says.
     */
    get outcomeUnknown(): boolean {
        return this.#outcomeUnknown
    }
}

/** The API answered with a status that is not a success. */
export class ApiError extends TradersPostError {
    /** @internal */
    static override readonly brand: string = 'ApiError'

    /** The HTTP status. */
    readonly status?: number
    /** The problem `code` of the answer, e.g. `not_found`: stable, switch on it, not on the message. */
    readonly code?: string
    /** The `application/problem+json` body of the answer, parsed. */
    readonly problem?: Problem
    /**
     * The body of the answer as text, as it came (what `problem` was parsed from). A successful answer the SDK could not use keeps it
     * too, except of an operation whose answer holds a secret (`streaming.open`, `strategies.getWebhook`, `strategies.rotateWebhook`).
     */
    readonly body?: string
    /** The id of the request (`X-Request-Id`), for a support request. */
    readonly requestId?: string
    /** The seconds the API asks to wait before trying again (`Retry-After`, as delay-seconds or an HTTP date); undefined when the answer has none. */
    readonly retryAfter?: number
    /** All the headers of the answer. */
    readonly headers?: Headers

    constructor(message: string, options: ApiErrorOptions = {}) {
        super(message, options)
        this.status = options.status
        this.code = options.code
        this.problem = options.problem
        this.body = options.body
        this.requestId = options.requestId
        this.retryAfter = options.retryAfter
        this.headers = options.headers
    }
}

/** 400: the request is malformed. */
export class BadRequestError extends ApiError {
    /** @internal */
    static override readonly brand: string = 'BadRequestError'
}

/** 401: the token is missing, wrong, expired or revoked. */
export class AuthenticationError extends ApiError {
    /** @internal */
    static override readonly brand: string = 'AuthenticationError'
}

/** 402: the plan does not include it. */
export class PaymentRequiredError extends ApiError {
    /** @internal */
    static override readonly brand: string = 'PaymentRequiredError'
}

/** 403: the token lacks a scope (`requiredScopes`), or the account may not do this. */
export class PermissionDeniedError extends ApiError {
    /** @internal */
    static override readonly brand: string = 'PermissionDeniedError'

    /** The scopes the call needs, when the problem names them. */
    get requiredScopes(): string[] {
        return (this.problem?.requiredScopes ?? []).map(String)
    }
}

/** 404: there is no such thing, or it is not yours. */
export class NotFoundError extends ApiError {
    /** @internal */
    static override readonly brand: string = 'NotFoundError'
}

/** 409: the call conflicts with the state, or its Idempotency-Key is in use by a call still running (`idempotency_in_progress`) or was kept after a failure that may have been applied. */
export class ConflictError extends ApiError {
    /** @internal */
    static override readonly brand: string = 'ConflictError'
}

/** 422: the request was not valid. `errors` names each field and what is wrong with it; it is empty when the problem is the request as a whole, e.g. an Idempotency-Key reused for a different request (`idempotency_key_reused`): switch on `code`. */
export class ValidationError extends ApiError {
    /** @internal */
    static override readonly brand: string = 'ValidationError'

    readonly errors: FieldError[]

    constructor(message: string, options: ApiErrorOptions = {}) {
        super(message, options)
        this.errors = (options.problem?.errors ?? []).filter(
            (entry): entry is FieldError =>
                'field' in entry &&
                typeof entry.field === 'string' &&
                typeof entry.message === 'string',
        )
    }
}

/** 429: too many requests; `retryAfter` says when to try again. */
export class RateLimitError extends ApiError {
    /** @internal */
    static override readonly brand: string = 'RateLimitError'
}

/** 5xx: the API failed. */
export class ServerError extends ApiError {
    /** @internal */
    static override readonly brand: string = 'ServerError'
}

/**
 * No whole answer arrived (it may have begun): the connection failed (refused, reset, DNS, TLS) before the end of one. `cause` has the
 * reason.
 */
export class APIConnectionError extends TradersPostError {
    /** @internal */
    static override readonly brand: string = 'APIConnectionError'
}

/** No whole answer arrived in time: the deadline (the `timeout` option) passed, for the headers or for the body. `cause` is kept. */
export class APITimeoutError extends TradersPostError {
    /** @internal */
    static override readonly brand: string = 'APITimeoutError'
}

/** A mistake in the configuration (no token, a bad base url or gateway url), found before any call. */
export class ConfigurationError extends TradersPostError {
    /** @internal */
    static override readonly brand: string = 'ConfigurationError'
}

/** An argument that cannot be valid (a subscription without channels, ...), found before any call. */
export class InvalidArgumentError extends TradersPostError {
    /** @internal */
    static override readonly brand: string = 'InvalidArgumentError'
}

/** The error for an answer of `status`. */
export function errorFor(
    status: number,
    message: string,
    options: ApiErrorOptions,
): ApiError {
    if (status === 400) return new BadRequestError(message, options)
    if (status === 401) return new AuthenticationError(message, options)
    if (status === 402) return new PaymentRequiredError(message, options)
    if (status === 403) return new PermissionDeniedError(message, options)
    if (status === 404) return new NotFoundError(message, options)
    if (status === 409) return new ConflictError(message, options)
    if (status === 422) return new ValidationError(message, options)
    if (status === 429) return new RateLimitError(message, options)
    if (status >= 500) return new ServerError(message, options)

    return new ApiError(message, options)
}
