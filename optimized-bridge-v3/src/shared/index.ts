// src/shared/index.ts
/**
 * Shared utilities for cross-chain bridge operations
 * 
 * This module exports all shared utilities in a clean, organized way.
 * Import what you need from this single entry point.
 * 
 * Example usage:
 * import { BRIDGE_CONFIG, executeV0Transaction, manageALT } from '@/shared'
 */

// Configuration
export { 
  BRIDGE_CONFIG,
  type SupportedChain,
  type ExplorerType,
  getEidForChain,
  getExplorerUrl,
  validateEnvironmentConfig,
} from './bridgeConfig';

// Bridge utilities
export {
  solanaAddressToBytes32,
  evmAddressToBytes32,
  isValidSolanaAddress,
  isValidEvmAddress,
  parseDecimalToUnits,
  formatUnitsToDecimal,
  calculateMinAmountWithSlippage,
  validateBasicPrerequisites,
  validateBridgeAmount,
  enhanceErrorMessage,
  logBridgeOperation,
  generateCacheKey,
  isCacheValid,
  formatSolAmount,
  formatTxHash,
  getEstimatedArrivalTime,
} from './bridgeUtils';

// ALT management
export {
  getExistingALT,
  prepareALTCreation,
  waitForALTActivation,
  manageALT,
  finalizeALTCreation,
  clearALTCache,
  getCachedALTInfo,
} from './altManager';

// Transaction utilities
export {
  getOptimalComputeUnits,
  createComputeBudgetInstructions,
  executeV0Transaction,
  executeLegacyTransaction,
  prepareSetupInstructions,
  prepareBridgeInstructions,
  simulateTransaction,
  calculateBridgeCosts,
  formatTransactionResult,
} from './transactionUtils';

// Re-export commonly used types
export type {
  SupportedChain,
  ExplorerType,
} from './bridgeConfig';