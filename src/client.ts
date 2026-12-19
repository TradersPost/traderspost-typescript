import { Configuration, type Middleware } from '../generated/src/runtime'
import { operations } from './operations.gen'

/** The `application/problem+json` body (RFC 9457) the API answers with. `code` is stable: switch on it, not on `detail`. */
export interface Problem {
    type?: string
    title?: string
    status?: number
    detail?: string
    code?: string
    [member: string]: unknown
}

/** Thrown for every non-2xx answer. */
export class ProblemError extends Error {
    constructor(
        readonly status: number,
        readonly problem: Problem,
        readonly requestId?: string,
    ) {
        super(problem.detail ?? problem.title ?? `HTTP ${status}`)
        this.name = 'ProblemError'
    }

    get code(): string | undefined {
        return this.problem.code
    }
}

export interface ClientOptions {
    /** A personal API token or an OAuth access token. */
    token: string
    /** Default https://api.traderspost.io */
    baseUrl?: string
    /**
     * Retries (default 3) after a 429, and after a 503 that carries Retry-After: the API says so for a failure it knows changed
     * nothing. A write is retried under the same Idempotency-Key. A 503 without Retry-After, or whose body says
     * `outcome_unknown`, may have been applied: it is returned, not retried, and the caller decides.
     */
    maxRetries?: number
    fetch?: typeof fetch
    /** For tests. */
    sleep?: (milliseconds: number) => Promise<void>
}

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** Whether the API invites a retry of this answer: a 429, or a 503 with Retry-After that does not say the outcome is unknown. */
async function retryable(response: Response): Promise<boolean> {
    if (response.status === 429) {
        return true
    }

    if (
        response.status !== 503 ||
        response.headers.get('Retry-After') === null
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

function retryDelay(response: Response, attempt: number): number {
    const header = response.headers.get('Retry-After')
    const seconds = header === null ? NaN : Number(header)

    if (!Number.isNaN(seconds)) {
        return Math.min(seconds, 30) * 1000
    }

    const date = header === null ? NaN : Date.parse(header)

    return Number.isNaN(date)
        ? Math.min(500 * 2 ** attempt, 8000)
        : Math.min(Math.max(date - Date.now(), 0), 30000)
}

/** fetch with an Idempotency-Key on every write and the retries the API invites (see `ClientOptions.maxRetries`), honoring Retry-After. */
function retryingFetch(options: ClientOptions): typeof fetch {
    const base = options.fetch ?? globalThis.fetch
    const sleep =
        options.sleep ??
        ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
    const maxRetries = options.maxRetries ?? 3

    return async (input, init) => {
        const headers = new Headers(init?.headers)
        const method = (init?.method ?? 'GET').toUpperCase()

        if (WRITES.has(method) && !headers.has('Idempotency-Key')) {
            headers.set('Idempotency-Key', crypto.randomUUID())
        }

        for (let attempt = 0; ; attempt++) {
            const response = await base(input, { ...init, headers })

            if (attempt >= maxRetries || !(await retryable(response))) {
                return response
            }

            await sleep(retryDelay(response, attempt))
        }
    }
}

const problems: Middleware = {
    async post({ response }) {
        if (response.ok) {
            return
        }

        let problem: Problem = {}

        try {
            problem = (await response.clone().json()) as Problem
        } catch {
            problem = { title: response.statusText }
        }

        throw new ProblemError(
            response.status,
            problem,
            response.headers.get('X-Request-Id') ?? undefined,
        )
    },
}

export type Client = ReturnType<typeof operations> & {
    paginate: typeof paginate
}

export function createClient(options: ClientOptions): Client {
    const configuration = new Configuration({
        basePath: (options.baseUrl ?? 'https://api.traderspost.io').replace(
            /\/$/,
            '',
        ),
        accessToken: options.token,
        fetchApi: retryingFetch(options),
        middleware: [problems],
    })

    return { ...operations(configuration), paginate }
}

interface Page<T> {
    data: T[]
    pagination: { hasMore: boolean; nextCursor?: string | null }
}

/** Every item of a list, following `next_cursor` until `has_more` is false: `for await (const s of client.paginate(client.strategies.list, { owned: true }))`. */
export async function* paginate<R extends object, T>(
    list: (request: R) => Promise<Page<T>>,
    request: R,
): AsyncGenerator<T> {
    let cursor: string | undefined

    for (;;) {
        const page = await list({ ...request, cursor } as R)

        yield* page.data

        if (!page.pagination.hasMore || !page.pagination.nextCursor) {
            return
        }

        cursor = page.pagination.nextCursor
    }
}
