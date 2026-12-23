import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'

function readDoc(relativePath: string): string {
  return readFileSync(resolve(__dirname, '../../content/docs', relativePath), 'utf-8')
}

const WALLET_GUIDES = [
  'getting-started/how-to-setup-your-metamask-wallet.mdx',
  'getting-started/how-to-setup-your-rabby-wallet.mdx',
  'getting-started/how-to-connect-wallets-to-mainnet.mdx',
  'getting-started/how-to-connect-wallets-to-testnet.mdx',
  'developer-guides/how-to-connect-wallets-to-devnet.mdx',
]

interface NetworkTable {
  doc: string
  chainId: string
  currencySymbol: string
}

/**
 * Collect every "add a custom network" table in a guide. A table is the run of
 * `| Parameter | Value |` rows that holds both a Chain ID and a Currency Symbol.
 */
function networkTables(doc: string): NetworkTable[] {
  const tables: NetworkTable[] = []
  let row: Record<string, string> = {}

  const flush = () => {
    if (row['Chain ID'] && row['Currency Symbol']) {
      tables.push({ doc, chainId: row['Chain ID'], currencySymbol: row['Currency Symbol'] })
    }
    row = {}
  }

  for (const line of readDoc(doc).split('\n')) {
    const cells = /^\s*\|\s*([^|]+?)\s*\|\s*`([^`]+)`\s*\|\s*$/.exec(line)
    if (cells) row[cells[1]] = cells[2]
    else if (!line.trim().startsWith('|')) flush()
  }
  flush()
  return tables
}

describe('wallet guide network tables', () => {
  const tables = WALLET_GUIDES.flatMap(networkTables)

  it('finds a network table in every wallet guide', () => {
    for (const doc of WALLET_GUIDES) {
      expect(tables.some((table) => table.doc === doc), doc).toBe(true)
    }
  })

  it('uses one currency symbol per chain ID across all guides', () => {
    const symbolsByChain = new Map<string, Set<string>>()
    for (const { chainId, currencySymbol } of tables) {
      symbolsByChain.set(chainId, (symbolsByChain.get(chainId) ?? new Set()).add(currencySymbol))
    }

    for (const [chainId, symbols] of symbolsByChain) {
      expect([...symbols], `chain ID ${chainId}`).toHaveLength(1)
    }
  })

  it('matches the mainnet fee token published in network details', () => {
    const details = readDoc('resources/network-details.mdx')
    const chainId = /\| EVM Chain ID \| `(\d+)` \|/.exec(details)?.[1]
    const feeToken = /\| Fee token \| `([^`]+)` \|/.exec(details)?.[1]
    expect(chainId).toBeDefined()
    expect(feeToken).toBeDefined()

    const mainnetTables = tables.filter((table) => table.chainId === chainId)
    expect(mainnetTables.length).toBeGreaterThan(0)
    for (const table of mainnetTables) {
      expect(table.currencySymbol, table.doc).toBe(feeToken)
    }
  })
})
