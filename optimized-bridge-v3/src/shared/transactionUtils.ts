// src/shared/transactionUtils.ts
/**
 * Transaction execution utilities for Solana operations
 * 
 * This module provides robust transaction execution with:
 * - Dynamic compute unit pricing based on network conditions
 * - Retry logic for failed transactions
 * - Proper error handling and user feedback
 * - Support for both legacy and v0 transactions with ALTs
 */

import {
  Connection,
  PublicKey,
  ComputeBudgetProgram,
  TransactionMessage,
  VersionedTransaction,
  TransactionInstruction,
  AddressLookupTableAccount,
  Transaction,
} from "@solana/web3.js";
import { BRIDGE_CONFIG } from "./bridgeConfig";
import { enhanceErrorMessage, formatSolAmount } from "./bridgeUtils";

// ====== TYPES ======

interface ComputeUnits {
  limit: number;
  price: number;
}

interface TransactionOptions {
  skipPreflight?: boolean;
  maxRetries?: number;
  description?: string;
}

interface TransactionResult {
  txHash: string;
  slot: number;
  computeUnitsUsed?: number;
  fee: number;
}

interface NetworkConditions {
  medianFee: number;
  recommendedFee: number;
  congestionLevel: 'low' | 'medium' | 'high';
}

// ====== COMPUTE UNIT MANAGEMENT ======

/**
 * Analyze current network conditions to determine optimal compute unit pricing
 */
async function analyzeNetworkConditions(connection: Connection): Promise<NetworkConditions> {
  try {
    const recentFees = await connection.getRecentPrioritizationFees();
    
    if (recentFees.length === 0) {
      return {
        medianFee: BRIDGE_CONFIG.COMPUTE_UNITS.MIN_PRICE,
        recommendedFee: BRIDGE_CONFIG.COMPUTE_UNITS.MIN_PRICE,
        congestionLevel: 'low',
      };
    }
    
    // Sort fees to find median
    const sortedFees = recentFees
      .map(fee => fee.prioritizationFee)
      .sort((a, b) => a - b);
    
    const medianFee = sortedFees[Math.floor(sortedFees.length / 2)];
    const averageFee = sortedFees.reduce((sum, fee) => sum + fee, 0) / sortedFees.length;
    const maxFee = Math.max(...sortedFees);
    
    // Determine congestion level
    let congestionLevel: 'low' | 'medium' | 'high' = 'low';
    if (medianFee > 1000) congestionLevel = 'high';
    else if (medianFee > 500) congestionLevel = 'medium';
    
    // Calculate recommended fee (10% above median, capped at MAX_PRICE)
    const recommendedFee = Math.max(
      BRIDGE_CONFIG.COMPUTE_UNITS.MIN_PRICE,
      Math.min(
        Math.floor(medianFee * BRIDGE_CONFIG.COMPUTE_UNITS.MULTIPLIER),
        BRIDGE_CONFIG.COMPUTE_UNITS.MAX_PRICE
      )
    );
    
    console.log(`📊 Network conditions:`, {
      medianFee,
      averageFee: Math.floor(averageFee),
      maxFee,
      recommendedFee,
      congestionLevel,
      sampleSize: recentFees.length,
    });
    
    return {
      medianFee,
      recommendedFee,
      congestionLevel,
    };
    
  } catch (error) {
    console.warn("⚠️ Failed to analyze network conditions, using defaults:", error);
    return {
      medianFee: BRIDGE_CONFIG.COMPUTE_UNITS.MIN_PRICE,
      recommendedFee: BRIDGE_CONFIG.COMPUTE_UNITS.MIN_PRICE,
      congestionLevel: 'low',
    };
  }
}

/**
 * Get optimal compute unit configuration based on network conditions
 */
export async function getOptimalComputeUnits(
  connection: Connection,
  transactionType: 'setup' | 'bridge' = 'bridge'
): Promise<ComputeUnits> {
  const conditions = await analyzeNetworkConditions(connection);
  
  const limit = transactionType === 'setup' 
    ? BRIDGE_CONFIG.COMPUTE_UNITS.SETUP
    : BRIDGE_CONFIG.COMPUTE_UNITS.BRIDGE;
  
  console.log(`💰 Optimal compute units for ${transactionType}:`, {
    limit: limit.toLocaleString(),
    price: conditions.recommendedFee,
    congestion: conditions.congestionLevel,
  });
  
  return {
    limit,
    price: conditions.recommendedFee,
  };
}

/**
 * Create compute budget instructions for transactions
 */
export function createComputeBudgetInstructions(computeUnits: ComputeUnits): TransactionInstruction[] {
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits.limit }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: computeUnits.price }),
  ];
}

// ====== TRANSACTION EXECUTION ======

/**
 * Execute a versioned transaction (v0) with optional Address Lookup Table
 * This is the main function for executing optimized transactions
 */
export async function executeV0Transaction(
  connection: Connection,
  payer: PublicKey,
  instructions: TransactionInstruction[],
  wallet: any,
  lookupTableAccounts?: AddressLookupTableAccount[],
  options: TransactionOptions = {}
): Promise<TransactionResult> {
  const {
    skipPreflight = false,
    maxRetries = BRIDGE_CONFIG.TIMEOUTS.MAX_RETRIES,
    description = "Transaction",
  } = options;
  
  console.log(`🎯 Executing ${description}...`);
  
  let lastError: Error | null = null;
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // Get fresh blockhash for each attempt
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
      
      // Create versioned transaction message
      const messageV0 = new TransactionMessage({
        payerKey: payer,
        recentBlockhash: blockhash,
        instructions: instructions,
      }).compileToV0Message(lookupTableAccounts || []);
      
      const transactionV0 = new VersionedTransaction(messageV0);
      
      // Sign transaction
      if (!wallet?.signTransaction) {
        throw new Error("Wallet signature required for transaction");
      }
      
      console.log(`✍️ Signing ${description} (attempt ${attempt}/${maxRetries})...`);
      const signedTx = await wallet.signTransaction(transactionV0);
      
      // Send transaction
      console.log(`📡 Broadcasting ${description}...`);
      const txHash = await connection.sendTransaction(signedTx, {
        skipPreflight,
        maxRetries: 2, // Internal RPC retries
      });
      
      // Confirm transaction
      console.log(`⏳ Confirming ${description}: ${txHash.slice(0, 8)}...`);
      const confirmation = await connection.confirmTransaction({
        signature: txHash,
        blockhash,
        lastValidBlockHeight,
      }, 'confirmed');
      
      if (confirmation.value.err) {
        throw new Error(`Transaction failed: ${confirmation.value.err}`);
      }
      
      // Get transaction details for fee calculation
      const txDetails = await connection.getTransaction(txHash, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0,
      });
      
      const fee = txDetails?.meta?.fee || 0;
      const computeUnitsUsed = txDetails?.meta?.computeUnitsConsumed;
      
      console.log(`✅ ${description} confirmed:`, {
        txHash: txHash.slice(0, 8) + '...',
        slot: confirmation.context.slot,
        fee: formatSolAmount(fee),
        computeUnits: computeUnitsUsed?.toLocaleString(),
      });
      
      return {
        txHash,
        slot: confirmation.context.slot,
        computeUnitsUsed,
        fee,
      };
      
    } catch (error: any) {
      lastError = error;
      console.warn(`⚠️ ${description} attempt ${attempt}/${maxRetries} failed:`, error.message);
      
      // Don't retry certain types of errors
      if (
        error.message.includes('User rejected') ||
        error.message.includes('Transaction signature verification failure') ||
        error.message.includes('Insufficient funds')
      ) {
        break;
      }
      
      // Wait before retrying (except on last attempt)
      if (attempt < maxRetries) {
        const delay = BRIDGE_CONFIG.TIMEOUTS.RETRY_DELAY * attempt; // Exponential backoff
        console.log(`⏳ Retrying ${description} in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
  
  // All attempts failed
  const enhancedMessage = enhanceErrorMessage(lastError || new Error('Unknown error'));
  throw new Error(`${description} failed after ${maxRetries} attempts: ${enhancedMessage}`);
}

/**
 * Execute a legacy transaction (for simple operations that don't need ALTs)
 */
export async function executeLegacyTransaction(
  connection: Connection,
  payer: PublicKey,
  instructions: TransactionInstruction[],
  wallet: any,
  options: TransactionOptions = {}
): Promise<TransactionResult> {
  const {
    skipPreflight = false,
    maxRetries = BRIDGE_CONFIG.TIMEOUTS.MAX_RETRIES,
    description = "Legacy Transaction",
  } = options;
  
  console.log(`🎯 Executing ${description} (legacy)...`);
  
  let lastError: Error | null = null;
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // Get fresh blockhash
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
      
      // Create legacy transaction
      const transaction = new Transaction();
      transaction.recentBlockhash = blockhash;
      transaction.feePayer = payer;
      
      // Add all instructions
      instructions.forEach(ix => transaction.add(ix));
      
      // Sign transaction
      if (!wallet?.signTransaction) {
        throw new Error("Wallet signature required for transaction");
      }
      
      console.log(`✍️ Signing ${description} (attempt ${attempt}/${maxRetries})...`);
      const signedTx = await wallet.signTransaction(transaction);
      
      // Send transaction
      console.log(`📡 Broadcasting ${description}...`);
      const txHash = await connection.sendTransaction(signedTx, {
        skipPreflight,
        maxRetries: 2,
      });
      
      // Confirm transaction
      console.log(`⏳ Confirming ${description}: ${txHash.slice(0, 8)}...`);
      const confirmation = await connection.confirmTransaction({
        signature: txHash,
        blockhash,
        lastValidBlockHeight,
      }, 'confirmed');
      
      if (confirmation.value.err) {
        throw new Error(`Transaction failed: ${confirmation.value.err}`);
      }
      
      // Get transaction details
      const txDetails = await connection.getTransaction(txHash, {
        commitment: 'confirmed',
      });
      
      const fee = txDetails?.meta?.fee || 0;
      const computeUnitsUsed = txDetails?.meta?.computeUnitsConsumed;
      
      console.log(`✅ ${description} confirmed:`, {
        txHash: txHash.slice(0, 8) + '...',
        slot: confirmation.context.slot,
        fee: formatSolAmount(fee),
        computeUnits: computeUnitsUsed?.toLocaleString(),
      });
      
      return {
        txHash,
        slot: confirmation.context.slot,
        computeUnitsUsed,
        fee,
      };
      
    } catch (error: any) {
      lastError = error;
      console.warn(`⚠️ ${description} attempt ${attempt}/${maxRetries} failed:`, error.message);
      
      // Don't retry certain errors
      if (
        error.message.includes('User rejected') ||
        error.message.includes('Transaction signature verification failure') ||
        error.message.includes('Insufficient funds')
      ) {
        break;
      }
      
      if (attempt < maxRetries) {
        const delay = BRIDGE_CONFIG.TIMEOUTS.RETRY_DELAY * attempt;
        console.log(`⏳ Retrying ${description} in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
  
  const enhancedMessage = enhanceErrorMessage(lastError || new Error('Unknown error'));
  throw new Error(`${description} failed after ${maxRetries} attempts: ${enhancedMessage}`);
}

// ====== TRANSACTION BUILDING HELPERS ======

/**
 * Prepare instructions for ALT setup transaction
 */
export async function prepareSetupInstructions(
  connection: Connection,
  createInstruction: TransactionInstruction,
  extendInstruction: TransactionInstruction
): Promise<TransactionInstruction[]> {
  const computeUnits = await getOptimalComputeUnits(connection, 'setup');
  
  return [
    ...createComputeBudgetInstructions(computeUnits),
    createInstruction,
    extendInstruction,
  ];
}

/**
 * Prepare instructions for bridge transaction
 */
export async function prepareBridgeInstructions(
  connection: Connection,
  bridgeInstruction: TransactionInstruction
): Promise<TransactionInstruction[]> {
  const computeUnits = await getOptimalComputeUnits(connection, 'bridge');
  
  return [
    ...createComputeBudgetInstructions(computeUnits),
    bridgeInstruction,
  ];
}

// ====== TRANSACTION SIMULATION ======

/**
 * Simulate a transaction before execution to estimate costs and catch errors
 */
export async function simulateTransaction(
  connection: Connection,
  payer: PublicKey,
  instructions: TransactionInstruction[],
  lookupTableAccounts?: AddressLookupTableAccount[]
): Promise<{
  success: boolean;
  computeUnitsUsed: number;
  fee: number;
  error?: string;
}> {
  try {
    console.log("🧪 Simulating transaction...");
    
    const { blockhash } = await connection.getLatestBlockhash();
    
    const messageV0 = new TransactionMessage({
      payerKey: payer,
      recentBlockhash: blockhash,
      instructions: instructions,
    }).compileToV0Message(lookupTableAccounts || []);
    
    const transactionV0 = new VersionedTransaction(messageV0);
    
    const simulation = await connection.simulateTransaction(transactionV0, {
      commitment: 'processed',
      sigVerify: false,
    });
    
    if (simulation.value.err) {
      return {
        success: false,
        computeUnitsUsed: 0,
        fee: 0,
        error: `Simulation failed: ${simulation.value.err}`,
      };
    }
    
    const computeUnitsUsed = simulation.value.unitsConsumed || 0;
    
    // Estimate fee (5000 lamports per signature + compute unit costs)
    const baseFeeLamports = 5000;
    const computeUnits = instructions.find(ix => 
      ix.programId.equals(ComputeBudgetProgram.programId) &&
      ix.data[0] === 2 // SetComputeUnitLimit instruction
    );
    
    // Basic fee estimation
    const estimatedFee = baseFeeLamports;
    
    console.log("✅ Transaction simulation successful:", {
      computeUnitsUsed: computeUnitsUsed.toLocaleString(),
      estimatedFee: formatSolAmount(estimatedFee),
    });
    
    return {
      success: true,
      computeUnitsUsed,
      fee: estimatedFee,
    };
    
  } catch (error: any) {
    console.warn("⚠️ Transaction simulation failed:", error.message);
    return {
      success: false,
      computeUnitsUsed: 0,
      fee: 0,
      error: error.message,
    };
  }
}

// ====== UTILITIES ======

/**
 * Calculate total estimated cost for a bridge operation
 */
export function calculateBridgeCosts(
  setupFee: number,
  bridgeFee: number,
  layerZeroFee: number
): {
  totalSOL: number;
  breakdown: {
    setup: number;
    bridge: number;
    layerZero: number;
  };
} {
  const totalSOL = (setupFee + bridgeFee + layerZeroFee) / 1e9;
  
  return {
    totalSOL,
    breakdown: {
      setup: setupFee / 1e9,
      bridge: bridgeFee / 1e9,
      layerZero: layerZeroFee / 1e9,
    },
  };
}

/**
 * Format transaction result for user display
 */
export function formatTransactionResult(
  result: TransactionResult,
  explorerBaseUrl: string
): {
  hash: string;
  shortHash: string;
  explorerUrl: string;
  fee: string;
  computeUnits?: string;
} {
  return {
    hash: result.txHash,
    shortHash: result.txHash.slice(0, 8) + '...',
    explorerUrl: explorerBaseUrl + result.txHash,
    fee: formatSolAmount(result.fee),
    computeUnits: result.computeUnitsUsed?.toLocaleString(),
  };
}