import type { TradersPostClient } from './operations.gen'

type Stubs = {
    [Group in keyof TradersPostClient]?: Partial<TradersPostClient[Group]>
}

/**
 * A client for tests: the methods you give are used, any other call throws, so a test never reaches a network by accident.
 *
 *     const client = fakeClient({ account: { get: async () => ({ id: '1', name: 'Test' }) as AccountDetails } })
 */
export function fakeClient(stubs: Stubs = {}): TradersPostClient {
    return new Proxy({} as TradersPostClient, {
        get(_target, group: string) {
            const stubbed = (stubs as Record<string, Record<string, unknown> | undefined>)[group]

            return new Proxy(stubbed ?? {}, {
                get(target, method: string) {
                    return (
                        target[method] ??
                        (() => {
                            throw new Error(`fakeClient: client.${group}.${method}() was called but not stubbed.`)
                        })
                    )
                },
            })
        },
    })
}
