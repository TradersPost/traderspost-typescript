import {
    BODY_LEFT_OUT,
    decompressed,
    MAX_SERVER_SECONDS,
    readLimited,
    retryAfterSeconds,
    foreignFailure,
    bounded,
    flattened,
    discardBody,
} from './internal'
import { DEFAULT_BASE_URL, DEFAULT_TIMEOUT, inBrowser } from './client'
import {
    APIConnectionError,
    APITimeoutError,
    ConfigurationError,
    InvalidArgumentError,
    TradersPostError,
} from './errors'
import { VERSION } from './version'

/** Every scope the API knows. */
export const SCOPES = [
    'read:account',
    'read:trading',
    'write:config',
    'write:trading:paper',
    'write:trading:live',
    'stream:market',
    'stream:trading',
] as const

/**
 * A permission an OAuth app asks for and a token carries. A token acts for one account and only within its scopes. The known ones
 * ({@link SCOPES}) complete in an editor; a scope a newer server adds is still a `Scope`, so `TokenSet.scopes` never lies.
 */
export type Scope = (typeof SCOPES)[number] | (string & {})

/** The sign-in page of the production API. */
export const DEFAULT_AUTHORIZATION_URL =
    'https://app.traderspost.io/oauth/authorize'

/** The scopes by name (`Scope.ReadAccount`), and `Scope.defaults()`, the ones to ask for when the app has no reason to ask for more. */
export const Scope = {
    ReadAccount: 'read:account',
    ReadTrading: 'read:trading',
    WriteConfig: 'write:config',
    WriteTradingPaper: 'write:trading:paper',
    WriteTradingLive: 'write:trading:live',
    StreamMarket: 'stream:market',
    StreamTrading: 'stream:trading',
    /** Everything except trading with real money, which an app asks for on purpose with `Scope.WriteTradingLive`. */
    defaults: (): Scope[] =>
        SCOPES.filter(scope => scope !== 'write:trading:live'),
} as const

/** The codes of an {@link OAuthError} that the client itself finds (the server's codes are those of RFC 6749). */
export const OAuthErrorCode = {
    /** A redirect whose state is not the one of the authorization request: it belongs to another sign-in. */
    StateMismatch: 'state_mismatch',
    /** A redirect from another authorization server than the one asked (RFC 9207), or with no issuer. */
    IssuerMismatch: 'issuer_mismatch',
    /** A redirect that carries neither a code nor an error. */
    MissingCode: 'missing_code',
    /** An answer of an OAuth endpoint that is not the JSON the standard describes. */
    BadResponse: 'bad_response',
} as const

export interface OAuthErrorOptions {
    code: string
    description?: string | undefined
    /** The HTTP status of the answer, 0 for an error found on a redirect. */
    status?: number | undefined
    /** Seconds the server asked to wait (the 429 of the token endpoint); undefined when it did not say. */
    retryAfter?: number | undefined
    /** The `WWW-Authenticate` header of the answer, which names the scheme a client must authenticate with. */
    challenge?: string | undefined
}

/**
 * What the OAuth helpers raise when an endpoint refuses the request (RFC 6749 section 5.2: `invalid_grant`, `invalid_client`,
 * `invalid_scope`, `invalid_target`, `temporarily_unavailable`, ...), when the person refused the approval (`access_denied` on the
 * redirect), or when the redirect is not the answer to this request ({@link OAuthErrorCode}). It is not an `ApiError`. A request that got
 * no whole answer is not one either: it is an `APIConnectionError` or `APITimeoutError`. It is a `TradersPostError`, and
 * `retryable` is true exactly for a 429, which does not spend the code.
 */
export class OAuthError extends TradersPostError {
    /** @internal */
    static override readonly brand: string = 'OAuthError'

    /** The `error` of the answer. */
    readonly code: string
    /** The `error_description`, for a person to read; empty when there is none. */
    readonly description: string
    /** The HTTP status of the answer, 0 for an error found on a redirect. */
    readonly status: number
    /** The seconds the server asked to wait (`Retry-After`), as `ApiError.retryAfter`; undefined when it did not say. */
    readonly retryAfter: number | undefined
    /** The `WWW-Authenticate` header of the answer, empty when there is none. */
    readonly challenge: string

    constructor(options: OAuthErrorOptions) {
        const description = options.description ?? ''
        const status = options.status ?? 0

        super(
            `oauth ${options.code}${description === '' ? '' : `: ${description}`}${
                status === 0 ? '' : ` (HTTP ${status})`
            }`,
            { retryable: status === 429 },
        )
        this.code = options.code
        this.description = description
        this.status = status
        this.retryAfter = options.retryAfter
        this.challenge = options.challenge ?? ''
    }
}

/** How a confidential app proves itself at the token endpoint. */
export type ClientAuthMethod =
    | 'none'
    | 'client_secret_post'
    | 'client_secret_basic'

/** The authorization server's description (RFC 8414), as {@link OAuth.discover} reads it: a field the server left out is `''`, `[]` or `false`. */
export interface OAuthMetadata {
    issuer: string
    authorizationEndpoint: string
    tokenEndpoint: string
    registrationEndpoint: string
    scopesSupported: Scope[]
    responseTypesSupported: string[]
    grantTypesSupported: string[]
    codeChallengeMethodsSupported: string[]
    tokenEndpointAuthMethodsSupported: string[]
    authorizationResponseIssParameterSupported: boolean
    clientIdMetadataDocumentSupported: boolean
}

/** The API's description as a resource (RFC 9728); a field the server left out is `''` or `[]`. */
export interface ProtectedResourceMetadata {
    resource: string
    authorizationServers: string[]
    scopesSupported: Scope[]
    bearerMethodsSupported: string[]
}

export interface OAuthConfig {
    /**
     * The API address; default `https://api.traderspost.io`. The token and registration endpoints are found under it unless named
     * below. Trailing slashes are removed, and the issuer of the server's description must equal what remains.
     */
    baseUrl?: string | undefined
    /** The app: a registered id, or the https address of its client metadata document. Not needed to `register()` or `discover()`. */
    clientId?: string | undefined
    /** The secret of a confidential app; keep it out of source control. */
    clientSecret?: string | undefined
    /** How the secret is sent. Default `client_secret_post` with a secret, else `none`. */
    clientAuth?: ClientAuthMethod | undefined
    /** The `fetch` to use (undici with a proxy agent, a test double, ...). Default: the global one. It is never asked to follow a redirect. */
    fetch?: typeof fetch | undefined
    /** Milliseconds to wait for a whole answer; default 30000, at most 3600000 (one hour: a larger one is that). Zero, negative, NaN or infinite is a `ConfigurationError`. */
    timeout?: number | undefined
    authorizationEndpoint?: string | undefined
    tokenEndpoint?: string | undefined
    registrationEndpoint?: string | undefined
}

/**
 * The configuration with the endpoints the server announced (see {@link OAuth.discover}).
 *
 * A blank or missing endpoint in the description keeps the endpoint already configured.
 *
 * @throws ConfigurationError for an issuer or endpoint that is not https (http is allowed for `localhost`, `127.0.0.1` and `[::1]`).
 */
export function withMetadata<Config extends OAuthConfig>(
    config: Config,
    metadata: OAuthMetadata,
): Config {
    checkGivenUrl(metadata.issuer, 'the issuer')
    checkGivenUrl(metadata.authorizationEndpoint, 'the authorization endpoint')
    checkGivenUrl(metadata.tokenEndpoint, 'the token endpoint')
    checkGivenUrl(metadata.registrationEndpoint, 'the registration endpoint')

    return {
        ...flattened(config),
        authorizationEndpoint:
            metadata.authorizationEndpoint || config.authorizationEndpoint,
        tokenEndpoint: metadata.tokenEndpoint || config.tokenEndpoint,
        registrationEndpoint:
            metadata.registrationEndpoint || config.registrationEndpoint,
    }
}

function isLoopback(host: string): boolean {
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
}

/** A backslash, a space or any control character: the parsers of an address disagree about these, so none is accepted. */
const UNSAFE_ADDRESS = /[\\\x00-\x20\x7f]/

/**
 * Refuses an address that is not https, except http for the machine you are on (`localhost`, `127.0.0.1`, `[::1]`), and an address
 * with user information, a backslash, a space or a control character. The error never repeats the address.
 */
function checkSecureUrl(
    value: string,
    what: string,
    error: new (message: string) => Error = ConfigurationError,
): void {
    let parsed: URL | undefined

    try {
        parsed = new URL(value)
    } catch {
        parsed = undefined
    }

    if (
        parsed === undefined ||
        UNSAFE_ADDRESS.test(value) ||
        parsed.username !== '' ||
        parsed.password !== '' ||
        parsed.host === '' ||
        !(
            parsed.protocol === 'https:' ||
            (parsed.protocol === 'http:' && isLoopback(parsed.hostname))
        )
    ) {
        throw new error(
            `${what} of the OAuth helpers must be an https address (http only for localhost, 127.0.0.1 and [::1]) without user information, backslash, space or control character`,
        )
    }
}

/** The same for an endpoint of the configuration: left out (`undefined`) is fine, but a given one, an empty one included, must be right. */
function checkConfiguredUrl(value: string | undefined, what: string): void {
    if (value !== undefined) {
        checkSecureUrl(value, what)
    }
}

/** The same for an address of a server's description, where blank means not given. */
function checkGivenUrl(value: string | undefined, what: string): void {
    if (value !== undefined && value !== '') {
        checkSecureUrl(value, what)
    }
}

const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/
const BODY_LIMIT = 1 << 20
/** The longest timeout: one hour. */
const MAX_TIMEOUT = 3_600_000
const INSPECT = Symbol.for('nodejs.util.inspect.custom')

function invalid(message: string): InvalidArgumentError {
    return new InvalidArgumentError(message)
}

function base64Url(bytes: Uint8Array): string {
    let binary = ''

    for (const byte of bytes) {
        binary += String.fromCharCode(byte)
    }

    return btoa(binary)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
}

function randomToken(bytes: number): string {
    return base64Url(globalThis.crypto.getRandomValues(new Uint8Array(bytes)))
}

/** A random PKCE code verifier (RFC 7636): 43 characters of the unreserved set, from 32 random bytes. */
export function newCodeVerifier(): string {
    return randomToken(32)
}

/** The S256 challenge of a verifier: the Base64 URL encoding, without padding, of its SHA-256 (WebCrypto, so it is asynchronous). */
export async function codeChallenge(verifier: string): Promise<string> {
    return base64Url(
        new Uint8Array(
            await globalThis.crypto.subtle.digest(
                'SHA-256',
                new TextEncoder().encode(verifier),
            ),
        ),
    )
}

/** Compares two texts by their UTF-8 bytes in a time that depends on the longer one only, never on where they differ. */
function sameText(a: string, b: string): boolean {
    const left = new TextEncoder().encode(a)
    const right = new TextEncoder().encode(b)
    let difference = left.length ^ right.length

    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        difference |= (left[i] ?? 0) ^ (right[i] ?? 0)
    }

    return difference === 0
}

/** The `resource_metadata` of the `WWW-Authenticate` header of a 401 or 403 (RFC 9728); undefined when the header carries none. */
export function resourceMetadataUrl(
    wwwAuthenticate: string,
): string | undefined {
    return /resource_metadata="([^"]+)"/i.exec(wwwAuthenticate)?.[1]
}

/** The `application/x-www-form-urlencoded` encoding RFC 6749 asks for Basic credentials: a space is `+`, only A-Z a-z 0-9 - . _ ~ stay. */
function formEscape(value: string): string {
    return encodeURIComponent(value)
        .replace(
            /[!'()*]/g,
            char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
        )
        .replace(/%20/g, '+')
}

export interface ClientRegistration {
    /** Shown on the approval screen, up to 100 characters. */
    name?: string | undefined
    /** 1 to 20 addresses: https, http on a loopback host, or a private-use scheme such as `com.example.app:/oauth2redirect`. */
    redirectUris: string[]
    /** `none` (the default: a public app that uses PKCE) or `client_secret_post` (a confidential app that gets a secret). */
    clientAuth?: 'none' | 'client_secret_post' | undefined
}

/** The app the server made. `clientSecret` is in the answer once. Printing it hides the secret. */
export class RegisteredClient {
    readonly clientId: string
    readonly clientSecret: string | undefined
    readonly clientIdIssuedAt: number | undefined
    readonly clientSecretExpiresAt: number | undefined
    readonly clientName: string | undefined
    readonly redirectUris: string[]
    readonly grantTypes: string[]
    readonly responseTypes: string[]
    readonly tokenEndpointAuthMethod: string | undefined

    constructor(raw: Record<string, unknown>) {
        const text = (value: unknown) =>
            typeof value === 'string' ? value : undefined
        const list = (value: unknown) =>
            Array.isArray(value)
                ? value.filter((v): v is string => typeof v === 'string')
                : []
        const number = (value: unknown) =>
            typeof value === 'number' ? value : undefined

        this.clientId = text(raw.client_id) ?? ''
        this.clientSecret = text(raw.client_secret)
        this.clientIdIssuedAt = number(raw.client_id_issued_at)
        this.clientSecretExpiresAt = number(raw.client_secret_expires_at)
        this.clientName = text(raw.client_name)
        this.redirectUris = list(raw.redirect_uris)
        this.grantTypes = list(raw.grant_types)
        this.responseTypes = list(raw.response_types)
        this.tokenEndpointAuthMethod = text(raw.token_endpoint_auth_method)
    }

    toString(): string {
        return `RegisteredClient{clientId: ${this.clientId}, clientName: ${JSON.stringify(this.clientName ?? '')}}`
    }

    toJSON(): Record<string, unknown> {
        return { clientId: this.clientId, clientName: this.clientName }
    }

    [INSPECT](): string {
        return this.toString()
    }
}

const MAX_DOCUMENT_TEXT = 100
const BROWSER_SCHEMES = [
    'javascript',
    'vbscript',
    'data',
    'blob',
    'file',
    'filesystem',
    'about',
    'ftp',
    'ws',
    'wss',
]

function byteLength(value: string): number {
    return new TextEncoder().encode(value).length
}

/** The address a client metadata document is served from (`ClientMetadata::assertDocumentUri` of the server). */
function checkDocumentAddress(clientId: string): void {
    const message =
        'the client id of a client metadata document is the https address it is served from: at most 100 characters, with a path and no query, user information, fragment or dot segment'
    let parsed: URL | undefined

    try {
        parsed = new URL(clientId)
    } catch {
        parsed = undefined
    }

    if (
        parsed === undefined ||
        byteLength(clientId) > MAX_DOCUMENT_TEXT ||
        UNSAFE_ADDRESS.test(clientId) ||
        parsed.protocol !== 'https:' ||
        parsed.host === '' ||
        !/^https:\/\/[^/?#]*\//i.test(clientId) ||
        parsed.username !== '' ||
        parsed.password !== '' ||
        clientId.includes('?') ||
        clientId.includes('#')
    ) {
        throw invalid(message)
    }

    // The address as written, not as the URL parser tidied it: `/./` and `/../` (also percent-encoded) are refused.
    const rawPath = /^https:\/\/[^/?#]*([^?#]*)/i.exec(clientId)?.[1] ?? ''

    for (const segment of rawPath.split('/')) {
        let decoded = segment

        try {
            decoded = decodeURIComponent(segment)
        } catch {
            decoded = segment
        }

        if (decoded === '.' || decoded === '..') {
            throw invalid(message)
        }
    }
}

/** A redirect address the server accepts (`RedirectUriPolicy`): https, http on a loopback host, or a private-use scheme. */
function checkRedirectUri(redirectUri: string): void {
    const message = `the redirect address ${JSON.stringify(redirectUri.length > 60 ? `${redirectUri.slice(0, 60)}...` : redirectUri)} must be https, http on localhost, 127.0.0.1 or [::1], or a private-use scheme such as com.example.app:/oauth2redirect, with no user information or fragment`
    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(redirectUri)?.[1]

    if (
        redirectUri === '' ||
        redirectUri.length > 2048 ||
        UNSAFE_ADDRESS.test(redirectUri) ||
        scheme === undefined ||
        redirectUri.includes('#')
    ) {
        throw invalid(message)
    }

    const lower = scheme.toLowerCase()
    let parsed: URL | undefined

    try {
        parsed = new URL(redirectUri)
    } catch {
        parsed = undefined
    }

    if (parsed === undefined) {
        throw invalid(message)
    }

    if (parsed.host === '') {
        // RFC 8252 section 7.1: a reverse domain name scheme with a path and no authority.
        if (
            lower === 'http' ||
            lower === 'https' ||
            BROWSER_SCHEMES.includes(lower) ||
            !lower.includes('.') ||
            parsed.username !== '' ||
            parsed.password !== '' ||
            parsed.pathname === ''
        ) {
            throw invalid(message)
        }

        return
    }

    if (
        parsed.username !== '' ||
        parsed.password !== '' ||
        (lower === 'http' && !isLoopback(parsed.hostname)) ||
        BROWSER_SCHEMES.includes(lower)
    ) {
        throw invalid(message)
    }
}

export interface ClientMetadataDocumentFields {
    /** The address the document is served from: https, at most 100 characters, with a path and no query, user information, fragment or dot segment. */
    clientId: string
    /** Shown on the approval screen, at most 100 characters. */
    clientName: string
    /** 1 to 20 addresses: https, http on a loopback host, or a private-use scheme. */
    redirectUris: string[]
    clientUri?: string | undefined
    logoUri?: string | undefined
}

/**
 * The JSON an app hosts at its own https address to use that address as its client id, with no registration
 * (`client_id_metadata_document_supported`). The server fetches it when someone first approves the app. It is always a public app.
 */
export class ClientMetadataDocument {
    constructor(readonly fields: ClientMetadataDocumentFields) {}

    /**
     * Validates the document the way the server does and writes it with the fixed fields a public app has: the client id is an https
     * address of at most 100 characters with a path and no query, user information, fragment or dot segment, the name is at most 100
     * characters, and each redirect address is https, http on a loopback host, or a private-use scheme (see {@link ClientRegistration}).
     */
    json(): string {
        const { clientId, clientName, redirectUris, clientUri, logoUri } =
            this.fields

        checkDocumentAddress(clientId)

        if (clientName.trim() === '') {
            throw invalid('a client metadata document needs a client_name')
        }

        if (byteLength(clientName) > MAX_DOCUMENT_TEXT) {
            throw invalid(
                `the client_name of a client metadata document is at most ${MAX_DOCUMENT_TEXT} characters`,
            )
        }

        if (redirectUris.length < 1 || redirectUris.length > 20) {
            throw invalid(
                'a client metadata document needs 1 to 20 redirect_uris',
            )
        }

        for (const redirectUri of redirectUris) {
            checkRedirectUri(redirectUri)
        }

        return JSON.stringify({
            client_id: clientId,
            client_name: clientName,
            redirect_uris: redirectUris,
            ...(clientUri === undefined || clientUri === ''
                ? {}
                : { client_uri: clientUri }),
            ...(logoUri === undefined || logoUri === ''
                ? {}
                : { logo_uri: logoUri }),
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
        })
    }
}

export interface AuthorizationParams {
    /** Where the person comes back to: one the app registered, exactly. */
    redirectUri: string
    /** The permissions to ask for. Empty or omitted asks for the read scopes only (`read:account`, `read:trading`). */
    scopes?: Scope[] | undefined
    /** Ties the answer to this request. Omitted makes a random one (the better choice). */
    state?: string | undefined
    /** RFC 8707: the API address; the server accepts the API address with or without the trailing slash, so leave it out unless a server asks. */
    resource?: string | undefined
}

export interface AuthorizationRequestFields {
    url: string
    state: string
    codeVerifier: string
}

/**
 * The sign-in page to send the person to, and what to keep until they come back (a server session, never the browser's address).
 * Printing it, inspecting it or turning it into JSON hides the code verifier; the property itself is readable.
 */
export class AuthorizationRequest {
    /** The page to send the person to. */
    readonly url: string
    /** To be compared with the `state` of the redirect ({@link parseCallback} does). */
    readonly state: string
    /** The secret half of the PKCE pair; {@link OAuth.exchange} sends it. */
    readonly codeVerifier: string

    constructor(fields: AuthorizationRequestFields) {
        this.url = fields.url
        this.state = fields.state
        this.codeVerifier = fields.codeVerifier
    }

    toString(): string {
        return `AuthorizationRequest{url: ${this.url}, state: ${this.state}}`
    }

    toJSON(): Record<string, unknown> {
        return { url: this.url, state: this.state }
    }

    [INSPECT](): string {
        return this.toString()
    }
}

/**
 * Reads the address the person came back to and returns the authorization code. It refuses, with an {@link OAuthError} and before
 * anything else, a redirect whose state is not the one of the request (`state_mismatch`) or whose `iss` is not the issuer of the
 * authorization server (`issuer_mismatch`, RFC 9207); then it raises the server's own refusal (`access_denied` when the person said
 * no) or, when there is none, returns the code. `issuer` is the `issuer` of {@link OAuth.discover}. The code works once.
 */
export function parseCallback(
    callbackUrl: string,
    state: string,
    issuer: string,
): string {
    if (state === '' || issuer === '') {
        throw invalid(
            'parseCallback needs the state of the request and the issuer of the server',
        )
    }

    let parsed: URL

    try {
        parsed = new URL(callbackUrl)
    } catch {
        // No cause: the parser's error holds the address, and with it the code and the state.
        throw new InvalidArgumentError('the redirect is not an address')
    }

    const query = parsed.searchParams

    // A repeated state, iss or code is ambiguous: refused as that parameter, never "the first one wins".
    if (
        query.getAll('state').length > 1 ||
        !sameText(query.get('state') ?? '', state)
    ) {
        throw new OAuthError({
            code: OAuthErrorCode.StateMismatch,
            description:
                'the redirect does not belong to the sign-in that was started, so it was ignored',
        })
    }

    if (
        query.getAll('iss').length > 1 ||
        !sameText(query.get('iss') ?? '', issuer)
    ) {
        throw new OAuthError({
            code: OAuthErrorCode.IssuerMismatch,
            description: `the redirect came from another authorization server than ${issuer}`,
        })
    }

    const error = query.get('error') ?? ''

    if (error !== '') {
        throw new OAuthError({
            code: error,
            description: query.get('error_description') ?? '',
        })
    }

    const code = query.get('code') ?? ''

    if (code === '' || query.getAll('code').length > 1) {
        throw new OAuthError({
            code: OAuthErrorCode.MissingCode,
            description: 'the redirect carries no code',
        })
    }

    return code
}

export interface TokenSetFields {
    accessToken: string
    /** Default `Bearer`. */
    tokenType?: string | undefined
    refreshToken: string
    scopes: Scope[]
    expiresAt?: Date | undefined
}

/**
 * What the token endpoint gives: store it, and use `accessToken` as the `token` of `createClient`, or return it from its
 * `tokenProvider`. Printing it, inspecting it or
 * turning it into JSON hides the tokens. To keep it, store the access token, the refresh token, `expiresAt` and the scopes yourself and
 * rebuild it with `new TokenSet({ accessToken, refreshToken, scopes, expiresAt })`.
 */
export class TokenSet {
    readonly accessToken: string
    /** the server's `token_type` (`Bearer` when it says none), the only type this SDK handles. */
    readonly tokenType: string
    /** Renews the access token; it is replaced at each renewal, so store the new one. Empty when the grant has none. */
    readonly refreshToken: string
    /** What the token may do, which can be less than was asked. */
    readonly scopes: Scope[]
    /** When the access token stops working, from the time of the answer; undefined when the server did not say. */
    readonly expiresAt: Date | undefined

    constructor(fields: TokenSetFields) {
        this.accessToken = fields.accessToken
        this.tokenType = fields.tokenType ?? 'Bearer'
        this.refreshToken = fields.refreshToken
        this.scopes = fields.scopes
        this.expiresAt = fields.expiresAt
    }

    /** Whether the access token is past `expiresAt`, or will be within `marginMs`: renew before a call, not after the 401. */
    expired(marginMs = 0): boolean {
        return (
            this.expiresAt !== undefined &&
            Date.now() + marginMs >= this.expiresAt.getTime()
        )
    }

    toString(): string {
        return `TokenSet{scopes: [${this.scopes.join(' ')}], expiresAt: ${this.expiresAt?.toISOString() ?? 'unknown'}}`
    }

    toJSON(): Record<string, unknown> {
        return { scopes: this.scopes, expiresAt: this.expiresAt }
    }

    [INSPECT](): string {
        return this.toString()
    }
}

export interface ExchangeParams {
    code: string
    /** The one of the authorization request, exactly. */
    redirectUri: string
    /** The one of the {@link AuthorizationRequest}. */
    codeVerifier: string
    /** Optional (RFC 8707), as in the request. */
    resource?: string | undefined
}

export interface RefreshParams {
    refreshToken: string
    /** Asks for fewer scopes than the grant has; a scope the grant never had is an `invalid_scope`. */
    scopes?: Scope[] | undefined
    resource?: string | undefined
}

function text(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function texts(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((v): v is string => typeof v === 'string')
        : []
}

/**
 * The lifetime of an access token in seconds, from a number or a numeric string, at most ten years. Zero or less (a given number) is 0:
 * expired now. Undefined (no expiry) for an absent, null, NaN or unparseable one.
 */
function lifetimeSeconds(value: unknown): number | undefined {
    const seconds =
        typeof value === 'number'
            ? value
            : typeof value === 'string' && value.trim() !== ''
              ? Number(value)
              : Number.NaN

    return Number.isNaN(seconds)
        ? undefined
        : Math.min(Math.max(seconds, 0), MAX_SERVER_SECONDS)
}

function splitScopes(list: unknown): Scope[] {
    return typeof list === 'string'
        ? (list.split(/\s+/).filter(Boolean) as Scope[])
        : []
}

/**
 * The sign-in of an app that acts for other people: it builds the authorization request, trades the code for tokens and renews them.
 * It needs no token and no client: pass the access token it returns to `createClient({ token })`. It never follows a redirect, since
 * a token request carries a secret.
 */
export class OAuth {
    readonly #baseUrl: string
    readonly #clientId: string
    readonly #clientSecret: string
    readonly #clientAuth: ClientAuthMethod
    readonly #fetch: typeof fetch | undefined
    readonly #timeout: number
    readonly #authorizationEndpoint: string | undefined
    readonly #tokenEndpoint: string | undefined
    readonly #registrationEndpoint: string | undefined

    /**
     * Raises `ConfigurationError` for a base URL or endpoint that is not https (http only for `localhost`, `127.0.0.1` and `[::1]`)
     * or has user information, a backslash, a space or a control character, a timeout that is not a positive finite number, an
     * unknown client authentication method, or a secret method without a secret.
     */
    constructor(config: OAuthConfig = {}) {
        const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')

        checkSecureUrl(baseUrl, 'the base URL')

        // The paths of the server are appended to it.
        if (/[?#]/.test(baseUrl)) {
            throw new ConfigurationError(
                'the base URL of the OAuth helpers must have no query or fragment',
            )
        }
        checkConfiguredUrl(
            config.authorizationEndpoint,
            'the authorization endpoint',
        )
        checkConfiguredUrl(config.tokenEndpoint, 'the token endpoint')
        checkConfiguredUrl(
            config.registrationEndpoint,
            'the registration endpoint',
        )

        const timeout = config.timeout ?? DEFAULT_TIMEOUT

        if (
            typeof timeout !== 'number' ||
            !Number.isFinite(timeout) ||
            timeout <= 0
        ) {
            throw new ConfigurationError(
                'the timeout of the OAuth helpers must be a positive, finite number of milliseconds',
            )
        }

        const secret = config.clientSecret ?? ''
        const method: ClientAuthMethod =
            config.clientAuth ?? (secret === '' ? 'none' : 'client_secret_post')

        if (
            !['none', 'client_secret_post', 'client_secret_basic'].includes(
                method,
            )
        ) {
            throw new ConfigurationError(
                `unknown client authentication method ${String(method)}`,
            )
        }

        if (method !== 'none' && secret === '') {
            throw new ConfigurationError(
                `the client authentication method ${method} needs a client secret`,
            )
        }

        this.#baseUrl = baseUrl
        this.#clientId = config.clientId ?? ''
        this.#clientSecret = secret
        this.#clientAuth = method
        this.#fetch = config.fetch
        this.#timeout = Math.min(timeout, MAX_TIMEOUT)
        this.#authorizationEndpoint = config.authorizationEndpoint
        this.#tokenEndpoint = config.tokenEndpoint
        this.#registrationEndpoint = config.registrationEndpoint
    }

    toString(): string {
        return `OAuth{baseUrl: ${this.#baseUrl}, clientId: ${this.#clientId}, clientAuth: ${this.#clientAuth}}`
    }

    toJSON(): Record<string, unknown> {
        return { baseUrl: this.#baseUrl, clientId: this.#clientId }
    }

    [INSPECT](): string {
        return this.toString()
    }

    /** Reads the authorization server's description from the API host (`/.well-known/oauth-authorization-server`, RFC 8414). */
    async discover(signal?: AbortSignal): Promise<OAuthMetadata> {
        const raw = (await this.#send(
            new Request(
                `${this.#baseUrl}/.well-known/oauth-authorization-server`,
            ),
            signal,
        )) as Record<string, unknown>
        const metadata: OAuthMetadata = {
            issuer: text(raw.issuer),
            authorizationEndpoint: text(raw.authorization_endpoint),
            tokenEndpoint: text(raw.token_endpoint),
            registrationEndpoint: text(raw.registration_endpoint),
            scopesSupported: texts(raw.scopes_supported),
            responseTypesSupported: texts(raw.response_types_supported),
            grantTypesSupported: texts(raw.grant_types_supported),
            codeChallengeMethodsSupported: texts(
                raw.code_challenge_methods_supported,
            ),
            tokenEndpointAuthMethodsSupported: texts(
                raw.token_endpoint_auth_methods_supported,
            ),
            authorizationResponseIssParameterSupported:
                raw.authorization_response_iss_parameter_supported === true,
            clientIdMetadataDocumentSupported:
                raw.client_id_metadata_document_supported === true,
        }

        // RFC 8414 section 3.3: the issuer is the address the description was read from, or it describes another server. The
        // comparison is exact: the base URL (without the trailing slashes the constructor removes) is the issuer, character for character.
        if (metadata.issuer !== this.#baseUrl) {
            throw new OAuthError({
                code: OAuthErrorCode.BadResponse,
                description: `the issuer of the description is not exactly ${this.#baseUrl}, which it was read from`,
                status: 200,
            })
        }

        return metadata
    }

    /** Reads the API's description as a resource (`/.well-known/oauth-protected-resource`, RFC 9728). */
    protectedResource(
        signal?: AbortSignal,
    ): Promise<ProtectedResourceMetadata> {
        return this.protectedResourceAt(
            `${this.#baseUrl}/.well-known/oauth-protected-resource`,
            signal,
        )
    }

    /** Reads it from the address a 401 named (see {@link resourceMetadataUrl}). */
    async protectedResourceAt(
        metadataUrl: string,
        signal?: AbortSignal,
    ): Promise<ProtectedResourceMetadata> {
        checkSecureUrl(
            metadataUrl,
            'the protected resource metadata address',
            InvalidArgumentError,
        )

        const raw = (await this.#send(
            new Request(metadataUrl),
            signal,
        )) as Record<string, unknown>

        return {
            resource: text(raw.resource),
            authorizationServers: texts(raw.authorization_servers),
            scopesSupported: texts(raw.scopes_supported),
            bearerMethodsSupported: texts(raw.bearer_methods_supported),
        }
    }

    /** Makes an app (`POST /oauth/register`), with no login and no review. */
    async register(
        registration: ClientRegistration,
        signal?: AbortSignal,
    ): Promise<RegisteredClient> {
        if (registration.redirectUris.length === 0) {
            throw invalid('an app needs at least one redirect URI')
        }

        const method = registration.clientAuth ?? 'none'

        if (method !== 'none' && method !== 'client_secret_post') {
            throw invalid(
                'an app registers with the client authentication method none or client_secret_post',
            )
        }

        const payload: Record<string, unknown> = {
            redirect_uris: registration.redirectUris,
            token_endpoint_auth_method: method,
        }

        if (registration.name !== undefined && registration.name !== '') {
            payload.client_name = registration.name
        }

        const answer = (await this.#send(
            new Request(
                this.#registrationEndpoint ?? `${this.#baseUrl}/oauth/register`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                },
            ),
            signal,
        )) as Record<string, unknown>
        const registered = new RegisteredClient(answer)

        if (registered.clientId === '') {
            throw new OAuthError({
                code: OAuthErrorCode.BadResponse,
                description:
                    'the registration answer has no client_id.' + BODY_LEFT_OUT,
            })
        }

        return registered
    }

    /** Builds the authorization request with S256 PKCE and a state. It sends nothing. */
    async newAuthorizationRequest(
        params: AuthorizationParams,
    ): Promise<AuthorizationRequest> {
        this.#needsClientId('an authorization request')

        if (params.redirectUri === '') {
            throw invalid('an authorization request needs a redirectUri')
        }

        let endpoint = this.#authorizationEndpoint

        if (endpoint === undefined) {
            if (this.#baseUrl !== DEFAULT_BASE_URL) {
                throw invalid(
                    `another server than ${DEFAULT_BASE_URL} says where its sign-in page is: use discover() and withMetadata()`,
                )
            }

            endpoint = DEFAULT_AUTHORIZATION_URL
        }

        const verifier = newCodeVerifier()
        const state =
            params.state === undefined || params.state === ''
                ? randomToken(24)
                : params.state
        const query = new URLSearchParams({
            response_type: 'code',
            client_id: this.#clientId,
            redirect_uri: params.redirectUri,
            state,
            code_challenge: await codeChallenge(verifier),
            code_challenge_method: 'S256',
        })

        if (params.scopes !== undefined && params.scopes.length > 0) {
            query.set('scope', params.scopes.join(' '))
        }

        if (params.resource !== undefined && params.resource !== '') {
            query.set('resource', params.resource)
        }

        return new AuthorizationRequest({
            url: `${endpoint}${endpoint.includes('?') ? '&' : '?'}${query}`,
            state,
            codeVerifier: verifier,
        })
    }

    /**
     * Trades the code for tokens. A code works once: using it again is an `invalid_grant` that also revokes what it issued.
     *
     * After an abort, a timeout, a connection error or an answer the SDK could not use (`bad_response`: a 5xx from a proxy, not
     * JSON, too large) the code may have reached the server: treat it as spent and start the authorization again.
     * `outcomeUnknown` speaks about API writes, not this call.
     */
    async exchange(
        params: ExchangeParams,
        signal?: AbortSignal,
    ): Promise<TokenSet> {
        if (
            typeof params.code !== 'string' ||
            params.code === '' ||
            typeof params.redirectUri !== 'string' ||
            params.redirectUri === ''
        ) {
            throw invalid('an exchange needs the code and the redirect URI')
        }

        if (
            typeof params.codeVerifier !== 'string' ||
            !VERIFIER_PATTERN.test(params.codeVerifier)
        ) {
            throw invalid(
                'the code verifier must be 43 to 128 characters of A-Z a-z 0-9 - . _ ~',
            )
        }

        this.#needsClientId('an exchange')

        const form = new URLSearchParams({
            grant_type: 'authorization_code',
            code: params.code,
            redirect_uri: params.redirectUri,
            code_verifier: params.codeVerifier,
        })

        if (params.resource !== undefined && params.resource !== '') {
            form.set('resource', params.resource)
        }

        return await this.#token(form, '', signal)
    }

    /**
     * Renews the access token. The refresh token rotates: store the one in the result. A server that answers none keeps the old one
     * valid, so the result carries it.
     *
     * After an abort, a timeout, a connection error or an answer the SDK could not use (`bad_response`: a 5xx from a proxy, not
     * JSON, too large) the server may have rotated the token: treat it as spent and do not send it again, which revokes the
     * whole grant. Ask the person to authorize again. `outcomeUnknown` speaks about API writes, not this call.
     */
    async refresh(
        params: RefreshParams,
        signal?: AbortSignal,
    ): Promise<TokenSet> {
        if (
            typeof params.refreshToken !== 'string' ||
            params.refreshToken === ''
        ) {
            throw invalid('a refresh needs the refresh token')
        }

        this.#needsClientId('a refresh')

        const form = new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: params.refreshToken,
        })

        if (params.scopes !== undefined && params.scopes.length > 0) {
            form.set('scope', params.scopes.join(' '))
        }

        if (params.resource !== undefined && params.resource !== '') {
            form.set('resource', params.resource)
        }

        return await this.#token(form, params.refreshToken, signal)
    }

    #needsClientId(what: string): void {
        if (this.#clientId === '') {
            throw invalid(`${what} needs the clientId of the app`)
        }
    }

    async #token(
        form: URLSearchParams,
        previousRefresh: string,
        signal: AbortSignal | undefined,
    ): Promise<TokenSet> {
        const headers: Record<string, string> = {
            'Content-Type': 'application/x-www-form-urlencoded',
        }

        if (this.#clientAuth === 'client_secret_basic') {
            // The id is in the Basic header, and Basic and a secret in the body are never both.
            // The escaped parts are ASCII only, so btoa takes them as they are.
            headers.Authorization = `Basic ${btoa(
                `${formEscape(this.#clientId)}:${formEscape(this.#clientSecret)}`,
            )}`
        } else {
            form.set('client_id', this.#clientId)

            if (this.#clientAuth === 'client_secret_post') {
                form.set('client_secret', this.#clientSecret)
            }
        }

        const answer = (await this.#send(
            new Request(this.#tokenEndpoint ?? `${this.#baseUrl}/oauth/token`, {
                method: 'POST',
                headers,
                body: form.toString(),
            }),
            signal,
        )) as Record<string, unknown>
        const accessToken =
            typeof answer.access_token === 'string' ? answer.access_token : ''

        if (accessToken === '') {
            throw new OAuthError({
                code: OAuthErrorCode.BadResponse,
                description:
                    'the token answer has no access_token.' + BODY_LEFT_OUT,
                status: 200,
            })
        }

        // Only the access token is needed: the code is spent, so a quirk of another field never loses the tokens.
        const tokenType = text(answer.token_type)

        if (tokenType !== '' && tokenType.toLowerCase() !== 'bearer') {
            throw new OAuthError({
                code: OAuthErrorCode.BadResponse,
                description:
                    'the token answer has a token type other than Bearer, and this SDK handles bearer tokens only.' +
                    BODY_LEFT_OUT,
                status: 200,
            })
        }

        const refreshToken = text(answer.refresh_token)
        const lifetime = lifetimeSeconds(answer.expires_in)

        return new TokenSet({
            accessToken,
            tokenType: tokenType === '' ? 'Bearer' : tokenType,
            refreshToken: refreshToken === '' ? previousRefresh : refreshToken,
            scopes: splitScopes(answer.scope),
            expiresAt:
                lifetime === undefined
                    ? undefined
                    : new Date(Date.now() + lifetime * 1000),
        })
    }

    /** Sends the request without a bearer token, follows no redirect, and reads a 2xx as JSON and any other answer as an OAuthError. */
    async #send(
        request: Request,
        caller: AbortSignal | undefined,
    ): Promise<unknown> {
        // A browser's `fetch` refuses to be called on anything but the global object.
        const base = (this.#fetch ?? globalThis.fetch).bind(globalThis)
        const host = new URL(request.url).host
        const controller = new AbortController()
        let timedOut = false
        const abort = () => controller.abort(caller?.reason)

        if (caller?.aborted) {
            abort()
        } else {
            caller?.addEventListener('abort', abort, { once: true })
        }

        const timer = setTimeout(() => {
            timedOut = true
            controller.abort()
        }, this.#timeout)
        const headers = new Headers(request.headers)

        headers.set('Accept', 'application/json')

        if (!inBrowser()) {
            headers.set('User-Agent', `traderspost-typescript/${VERSION}`)
            // An unpacker loses what arrived when the connection breaks, and with it the tokens. A browser does not let a
            // caller set this header.
            headers.set('Accept-Encoding', 'identity')
        }

        let response: Response
        let body: string | undefined

        try {
            const form =
                request.method === 'GET' ? undefined : await request.text()
            // A `fetch` of the caller's may ignore the signal, so an aborted request is never handed to it.
            controller.signal.throwIfAborted()
            response = await bounded(
                Promise.resolve(
                    base(request.url, {
                        method: request.method,
                        headers,
                        body: form,
                        redirect: 'manual',
                        signal: controller.signal,
                    }),
                ),
                controller.signal,
                discardBody,
            )
            body = await readText(response, controller.signal, caller)
        } catch (cause) {
            if (caller?.aborted) {
                throw cause
            }

            const failure =
                this.#fetch === undefined
                    ? {
                          text:
                              cause instanceof Error
                                  ? cause.message
                                  : 'unknown reason',
                          cause,
                      }
                    : foreignFailure(cause)

            throw timedOut
                ? new APITimeoutError(
                      `The OAuth request to ${host} timed out after ${this.#timeout} ms.`,
                      { cause: failure.cause },
                  )
                : new APIConnectionError(
                      `The OAuth request to ${host} failed: ${failure.text}`,
                      { cause: failure.cause },
                  )
        } finally {
            clearTimeout(timer)
            caller?.removeEventListener('abort', abort)
        }

        // The answer to a POST (a token, a registration) holds a secret; the metadata read with a GET holds none.
        const leftOut =
            request.method === 'POST' && response.status < 300
                ? `.${BODY_LEFT_OUT}`
                : ''

        if (body === undefined) {
            throw new OAuthError({
                code: OAuthErrorCode.BadResponse,
                description: `the answer of ${host} is larger than 1 MiB${leftOut}`,
                status: response.status,
            })
        }

        if (response.status >= 300) {
            const seconds = retryAfterSeconds(
                response.headers.get('Retry-After'),
            )
            let parsed: { error?: unknown; error_description?: unknown } = {}

            try {
                const value: unknown = JSON.parse(body)

                if (typeof value === 'object' && value !== null) {
                    parsed = value as typeof parsed
                }
            } catch {
                parsed = {}
            }

            const hasError =
                typeof parsed.error === 'string' && parsed.error !== ''

            throw new OAuthError({
                code: hasError
                    ? (parsed.error as string)
                    : OAuthErrorCode.BadResponse,
                description: hasError
                    ? typeof parsed.error_description === 'string'
                        ? parsed.error_description
                        : ''
                    : `${host} answered ${response.status} with no OAuth error`,
                status: response.status,
                retryAfter: seconds,
                challenge: response.headers.get('WWW-Authenticate') ?? '',
            })
        }

        let answer: unknown

        try {
            answer = JSON.parse(body)
        } catch {
            throw new OAuthError({
                code: OAuthErrorCode.BadResponse,
                description: `the answer of ${host} is not JSON${leftOut}`,
                status: response.status,
            })
        }

        if (
            typeof answer !== 'object' ||
            answer === null ||
            Array.isArray(answer)
        ) {
            throw new OAuthError({
                code: OAuthErrorCode.BadResponse,
                description: `the answer of ${host} is not a JSON object${leftOut}`,
                status: response.status,
            })
        }

        return answer
    }
}

/** The text of an answer, undefined when it is over 1 MiB: an OAuth endpoint's answer is small, and a larger one is not one of theirs. */
async function readText(
    response: Response,
    signal: AbortSignal,
    caller: AbortSignal | undefined,
): Promise<string | undefined> {
    let cut: Uint8Array<ArrayBuffer> | undefined

    try {
        const received = await readLimited(
            response,
            BODY_LIMIT,
            signal,
            part => (cut = part),
        )
        const bytes =
            received === undefined
                ? undefined
                : await decompressed(response, received, BODY_LIMIT)

        return bytes === undefined ? undefined : new TextDecoder().decode(bytes)
    } catch (cause) {
        const text = new TextDecoder().decode(cut)

        // A whole token answer is kept however the connection ended, a stall until the timeout included: the code or
        // refresh token that bought it is spent. An error answer keeps its status, except when the time ran out.
        if (
            caller?.aborted ||
            (response.ok ? !isObject(text) : signal.aborted)
        ) {
            throw cause
        }

        return text
    }
}

/** Whether the text is a whole JSON object: one cut anywhere does not parse. */
function isObject(text: string): boolean {
    try {
        const value: unknown = JSON.parse(text)

        return (
            typeof value === 'object' && value !== null && !Array.isArray(value)
        )
    } catch {
        return false
    }
}
