import { createClient } from '@traderspost/sdk'

// Reads TRADERSPOST_TOKEN, and TRADERSPOST_BASE_URL (default https://api.traderspost.io, which is production).
const client = createClient()

async function main(): Promise<void> {
    for await (const strategy of client.strategies.listAll({ owned: true })) {
        console.log(strategy.id, strategy.name)
    }
}

main().catch(error => {
    console.error(error)
    process.exit(1)
})
