import { createClient, VERSION, NotFoundError, OrderSide, type ListStrategiesRequest, type TradersPostClient } from '@traderspost/sdk'

const client: TradersPostClient = createClient({ token: 't' })

export async function names(): Promise<string[]> {
    const names: string[] = []

    for await (const strategy of client.strategies.listAll({ owned: true })) {
        names.push(strategy.name)
    }

    try {
        await client.orders.previewCreate({ id: 'a', body: { symbol: 'AAPL', side: OrderSide.Buy, orderType: 'market', quantity: '1' } })
    } catch (error) {
        if (error instanceof NotFoundError) {
            names.push(error.code ?? '')
        }
    }

    return names
}

export const request: ListStrategiesRequest = { owned: undefined, orderBy: undefined }
export const baseUrl = createClient({ token: 't', baseUrl: process.env.TRADERSPOST_BASE_URL })
export const version: string = VERSION
