import type { TradersPostClient } from './operations.gen'

type Stubs = {
    [Group in Exclude<keyof TradersPostClient, 'stream'>]?: Partial<
        TradersPostClient[Group]
    >
} & {
    /** What `client.stream()` returns in the test: a `Stream` over a fake `webSocket`, see the README. */
    stream?: TradersPostClient['stream']
}

/**
 * A client for tests: the methods you give are used, any other call throws, so a test never reaches a network by accident.
 *
 *     const client = fakeClient({ account: { get: async () => ({ id: '1', name: 'Test' }) as AccountDetails } })
 */
export function fakeClient(stubs: Stubs = {}): TradersPostClient {
    return new Proxy({} as TradersPostClient, {
        get(_target, group: string) {
            if (group === 'stream') {
                return (
                    stubs.stream ??
                    (() => {
                        throw new Error(
                            'fakeClient: client.stream() was called but not stubbed.',
                        )
                    })
                )
            }

            const stubbed = (
                stubs as Record<string, Record<string, unknown> | undefined>
            )[group]

            return new Proxy(stubbed ?? {}, {
                get(target, method: string) {
                    return (
                        target[method] ??
                        (() => {
                            throw new Error(
                                `fakeClient: client.${group}.${method}() was called but not stubbed.`,
                            )
                        })
                    )
                },
            })
        },
    })
}
