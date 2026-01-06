// src/shared/bridgeUtils.ts
/**
 * Shared utility functions for bridge operations
 * These functions are used by both Solana→EVM and EVM→Solana bridge implementations
 */

import { Connection, PublicKey } from "@solana/web3.js";
import { WalletContextState } from "@solana/wallet-adapter-react";
import { BRIDGE_CONFIG } from "./bridgeConfig";
import bs58 from "bs58";

// ====== ADDRESS CONVERSION UTILITIES ======

/**
 * Convert a Solana address (base58) to bytes32 format for LayerZero
 * Used when bridging FROM Solana TO EVM chains
 */
export function solanaAddressToBytes32(solanaAddress: string): string {
  try {
    const decoded = bs58.decode(solanaAddress);
    const hex = Buffer.from(decoded).toString('hex').padStart(64, '0');
    return '0x' + hex;
  } catch (error) {
    throw new Error(`Invalid Solana address: ${solanaAddress}`);
  }
}

/**
 * Convert an EVM address (hex) to bytes32 format for LayerZero
 * Used when bridging FROM EVM TO Solana
 */
export function evmAddressToBytes32(evmAddress: string): Uint8Array {
  try {
    // Remove 0x prefix if present
    const cleanAddress = evmAddress.startsWith('0x') ? evmAddress.slice(2) : evmAddress;
    
    // Validate hex format
    if (!/^[0-9a-fA-F]{40}$/.test(cleanAddress)) {
      throw new Error(`Invalid EVM address format: ${evmAddress}`);
    }
    
    // Convert to bytes32 (32 bytes, padded with zeros)
    const addressBytes = Buffer.from(cleanAddress, 'hex');
    const bytes32 = Buffer.alloc(32);
    addressBytes.copy(bytes32, 12); // EVM addresses are 20 bytes, so start at offset 12
    
    return new Uint8Array(bytes32);
  } catch (error) {
    throw new Error(`Failed to convert EVM address: ${evmAddress}`);
  }
}

/**
 * Validate if a string is a valid Solana address
 */
export function isValidSolanaAddress(address: string): boolean {
  try {
    const pubkey = new PublicKey(address);
    return PublicKey.isOnCurve(pubkey.toBytes());
  } catch {
    return false;
  }
}

/**
 * Validate if a string is a valid EVM address
 */
export function isValidEvmAddress(address: string): boolean {
  const cleanAddress = address.startsWith('0x') ? address.slice(2) : address;
  return /^[0-9a-fA-F]{40}$/.test(cleanAddress);
}

// ====== AMOUNT CONVERSION UTILITIES ======

/**
 * Convert UI amount (like "1.5") to blockchain units (considering decimals)
 * Example: "1.5" with 9 decimals becomes 1500000000n
 */
export function parseDecimalToUnits(amountUi: string, decimals: number): bigint {
  try {
    const [integer, fractional = ""] = String(amountUi).trim().split(".");
    const paddedFractional = (fractional + "0".repeat(decimals)).slice(0, decimals);
    return BigInt((integer || "0") + paddedFractional);
  } catch (error) {
    throw new Error(`Invalid amount format: ${amountUi}`);
  }
}

/**
 * Convert blockchain units back to UI format
 * Example: 1500000000n with 9 decimals becomes "1.5"
 */
export function formatUnitsToDecimal(amountUnits: bigint, decimals: number): string {
  const amountStr = amountUnits.toString();
  const len = amountStr.length;
  
  if (len <= decimals) {
    const padded = amountStr.padStart(decimals, '0');
    return '0.' + padded;
  } else {
    const integerPart = amountStr.slice(0, len - decimals);
    const fractionalPart = amountStr.slice(len - decimals);
    return integerPart + '.' + fractionalPart.replace(/0+$/, '');
  }
}

/**
 * Calculate minimum amount after slippage
 */
export function calculateMinAmountWithSlippage(
  amount: bigint, 
  slippagePercent: number = BRIDGE_CONFIG.SLIPPAGE.DEFAULT
): bigint {
  if (slippagePercent < BRIDGE_CONFIG.SLIPPAGE.MIN || slippagePercent > BRIDGE_CONFIG.SLIPPAGE.MAX) {
    throw new Error(`Slippage must be between ${BRIDGE_CONFIG.SLIPPAGE.MIN}% and ${BRIDGE_CONFIG.SLIPPAGE.MAX}%`);
  }
  
  return (amount * BigInt(100 - slippagePercent)) / 100n;
}

// ====== VALIDATION UTILITIES ======

/**
 * Validate basic bridge prerequisites
 */
export async function validateBasicPrerequisites(
  connection: Connection,
  wallet: WalletContextState
): Promise<void> {
  if (!connection) {
    throw new Error("Connection missing");
  }
  
  if (!wallet?.publicKey) {
    throw new Error("Wallet not connected");
  }
  
  // Check SOL balance for fees
  const solBalance = await connection.getBalance(wallet.publicKey);
  if (solBalance < BRIDGE_CONFIG.MIN_BALANCES.SOL) {
    const minSol = BRIDGE_CONFIG.MIN_BALANCES.SOL / 1e9;
    throw new Error(
      `Insufficient SOL balance for transaction fees. ` +
      `Minimum required: ${minSol} SOL, ` +
      `Current balance: ${(solBalance / 1e9).toFixed(4)} SOL`
    );
  }
}

/**
 * Validate bridge amount
 */
export function validateBridgeAmount(amountUi: string): void {
  if (!amountUi || amountUi.trim() === "") {
    throw new Error("Amount is required");
  }
  
  const amount = parseFloat(amountUi);
  if (isNaN(amount) || amount <= 0) {
    throw new Error("Amount must be a positive number");
  }
  
  // Check for reasonable limits (adjust as needed)
  if (amount > 1000000) {
    throw new Error("Amount exceeds maximum limit (1,000,000)");
  }
  
  if (amount < 0.000001) {
    throw new Error("Amount is too small (minimum: 0.000001)");
  }
}

// ====== ERROR HANDLING UTILITIES ======

/**
 * Enhanced error messages for common bridge failures
 */
export function enhanceErrorMessage(error: Error): string {
  const message = error.message.toLowerCase();
  
  if (message.includes("token account does not exist")) {
    return "You need to create a token account first. Please ensure you have FUCKCOIN tokens in your wallet.";
  }
  
  if (message.includes("insufficient sol balance")) {
    return "Insufficient SOL for transaction fees. Please add at least 0.01 SOL to your wallet.";
  }
  
  if (message.includes("failed to activate alt")) {
    return "Address Lookup Table creation failed. Please try again or contact support.";
  }
  
  if (message.includes("user rejected")) {
    return "Transaction was cancelled by user.";
  }
  
  if (message.includes("blockhash not found")) {
    return "Network congestion detected. Please try again in a few moments.";
  }
  
  if (message.includes("insufficient funds")) {
    return "Insufficient token balance for this transaction.";
  }
  
  if (message.includes("slippage")) {
    return "Price moved too much during transaction. Please try again with higher slippage tolerance.";
  }
  
  // Return original message if no specific enhancement found
  return error.message;
}

/**
 * Log bridge operation details for debugging
 */
export function logBridgeOperation(
  direction: "SOLANA_TO_EVM" | "EVM_TO_SOLANA",
  params: {
    amount: string;
    from: string;
    to: string;
    sourceChain: string;
    destinationChain: string;
  }
): void {
  console.log(`🌉 Bridge Operation: ${direction}`);
  console.log("📋 Parameters:", {
    amount: params.amount,
    from: params.from.slice(0, 8) + "...",
    to: params.to.slice(0, 8) + "...",
    route: `${params.sourceChain} → ${params.destinationChain}`,
    timestamp: new Date().toISOString(),
  });
}

// ====== CACHE UTILITIES ======

/**
 * Generate cache key for various bridge operations
 */
export function generateCacheKey(prefix: string, ...parts: string[]): string {
  return prefix + parts.join("_");
}

/**
 * Check if cached data is still valid
 */
export function isCacheValid(timestamp: number, expiryMs: number = BRIDGE_CONFIG.ALT_CACHE.EXPIRY): boolean {
  return Date.now() - timestamp < expiryMs;
}

// ====== FORMAT UTILITIES ======

/**
 * Format SOL amount for display
 */
export function formatSolAmount(lamports: number): string {
  return (lamports / 1e9).toFixed(6) + " SOL";
}

/**
 * Format transaction hash for display (first 8 chars + ...)
 */
export function formatTxHash(txHash: string): string {
  return txHash.slice(0, 8) + "...";
}

/**
 * Get estimated arrival time for bridge operation
 */
export function getEstimatedArrivalTime(direction: "SOLANA_TO_EVM" | "EVM_TO_SOLANA"): string {
  return direction === "SOLANA_TO_EVM" 
    ? BRIDGE_CONFIG.BRIDGE_TIMING.SOLANA_TO_EVM
    : BRIDGE_CONFIG.BRIDGE_TIMING.EVM_TO_SOLANA;
}