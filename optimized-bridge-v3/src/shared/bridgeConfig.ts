// src/shared/bridgeConfig.ts
/**
 * Centralized configuration for all bridge operations
 * This file contains all the constants and settings used across both bridge directions
 */

export const BRIDGE_CONFIG = {
  // Solana Program Addresses
  SOLANA: {
    PROGRAM_ID: process.env.NEXT_PUBLIC_SOLANA_PROGRAM_ADDRESS || "35HGYhkESo9uT8ni8ArAvhFKUtU4E8cgNKVEJJWe1SHK",
    OFT_STORE: process.env.NEXT_PUBLIC_SOLANA_OFT_STORE || "AkqcEt5JdaCzQsaZsAhpkXciJpW6UU1FnVUfmanfk7Fc",
    TOKEN_MINT: process.env.NEXT_PUBLIC_SOLANA_OFT_MINT_ADDRESS || "Cz75ZtjwgZmr5J1VDBRTm5ZybZvEFR5DEdb8hEy59pWq",
    TOKEN_ESCROW: process.env.NEXT_PUBLIC_SOLANA_ESCROW_ADDRESS || "4Np7RjDwJ2RJwgmaLsve91dhHKWMuU4wq17FNyqWkHoa",
  },

  // LayerZero Endpoint IDs for different blockchains
  EIDs: {
    SOLANA: 30168,
    ETHEREUM: 30101,
    BASE: 30184,
    // Add more chains as needed
  },

  // Compute Unit Configuration for Solana transactions
  COMPUTE_UNITS: {
    SETUP: 150_000,      // For ALT creation transactions
    BRIDGE: 150_000,     // For bridge transactions
    MIN_PRICE: 400,      // Minimum micro-lamports per compute unit
    MAX_PRICE: 2000,     // Maximum micro-lamports per compute unit
    MULTIPLIER: 1.1,     // Multiplier for dynamic pricing (10% above median)
  },

  // Timeout and retry configurations
  TIMEOUTS: {
    ALT_ACTIVATION: 5000,    // Time to wait for ALT activation (5 seconds)
    CONFIRMATION: 30000,     // Transaction confirmation timeout (30 seconds)
    RETRY_DELAY: 2000,       // Delay between retry attempts (2 seconds)
    MAX_RETRIES: 3,          // Maximum number of retry attempts
  },

  // Slippage protection settings
  SLIPPAGE: {
    DEFAULT: 2,  // 2% default slippage protection
    MIN: 1,      // Minimum allowed slippage
    MAX: 5,      // Maximum allowed slippage
  },

  // Address Lookup Table caching
  ALT_CACHE: {
    EXPIRY: 24 * 60 * 60 * 1000,  // 24 hours in milliseconds
    PREFIX: 'oft_alt_',            // Cache key prefix
  },

  // Minimum balances required for operations
  MIN_BALANCES: {
    SOL: 0.01 * 1e9,  // 0.01 SOL minimum for transaction fees (in lamports)
  },

  // Bridge timing estimates
  BRIDGE_TIMING: {
    SOLANA_TO_EVM: "1-10 minutes",
    EVM_TO_SOLANA: "1-10 minutes",
  },

  // Explorer URLs for different networks
  EXPLORERS: {
    SOLANA: "https://solscan.io/tx/",
    ETHEREUM: "https://etherscan.io/tx/",
    BASE: "https://basescan.org/tx/",
    LAYERZERO: "https://layerzeroscan.com/tx/",
  },
} as const;

// Type definitions for better TypeScript support
export type SupportedChain = keyof typeof BRIDGE_CONFIG.EIDs;
export type ExplorerType = keyof typeof BRIDGE_CONFIG.EXPLORERS;

/**
 * Get the LayerZero Endpoint ID for a given chain
 */
export function getEidForChain(chain: SupportedChain): number {
  return BRIDGE_CONFIG.EIDs[chain];
}

/**
 * Get the appropriate explorer URL for a transaction
 */
export function getExplorerUrl(explorerType: ExplorerType, txHash: string): string {
  return BRIDGE_CONFIG.EXPLORERS[explorerType] + txHash;
}

/**
 * Validate that all required environment variables are set
 */
export function validateEnvironmentConfig(): { valid: boolean; missing: string[] } {
  const required = [
    'NEXT_PUBLIC_SOLANA_PROGRAM_ADDRESS',
    'NEXT_PUBLIC_SOLANA_OFT_STORE',
    'NEXT_PUBLIC_SOLANA_OFT_MINT_ADDRESS',
    'NEXT_PUBLIC_SOLANA_ESCROW_ADDRESS',
  ];

  const missing = required.filter(key => !process.env[key]);

  return {
    valid: missing.length === 0,
}
    missing,
  };