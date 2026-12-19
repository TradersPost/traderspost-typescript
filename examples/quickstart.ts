import { createClient } from '@traderspost/sdk'

const client = createClient({ token: process.env.TRADERSPOST_TOKEN! })

async function main(): Promise<void> {
    for await (const strategy of client.paginate(client.strategies.list, {
        owned: true,
    })) {
        console.log(strategy.id, strategy.name)
    }
}

main().catch(error => {
    console.error(error)
    process.exit(1)
})
