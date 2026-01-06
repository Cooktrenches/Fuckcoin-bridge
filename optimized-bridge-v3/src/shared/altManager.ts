// src/shared/altManager.ts
/**
 * Address Lookup Table (ALT) Management System
 * 
 * This module handles the creation, caching, and reuse of Address Lookup Tables
 * to optimize Solana transaction size and reduce the 1232-byte limit issues.
 * 
 * Key Features:
 * - ALT caching for 24 hours to avoid recreating tables
 * - Automatic validation of cached ALTs
 * - Optimized address compression
 */

import {
Connection,
  PublicKey,
  AddressLookupTableProgram,
  TransactionInstruction,
  AddressLookupTableAccount,
} from "@solana/web3.js";

import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { BRIDGE_CONFIG } from "./bridgeConfig";
import { generateCacheKey, isCacheValid } from "./bridgeUtils";

// ====== TYPES ======

interface CachedALT {
  address: string;
  timestamp: number;
  remoteEid: number;
  addressCount: number;
}

interface ALTCreationResult {
  lookupTableAddress: PublicKey;
  createInstruction: TransactionInstruction;
  extendInstruction: TransactionInstruction;
}

interface ALTManagerResult {
  alt: AddressLookupTableAccount;
  setupTxHash?: string;
  wasFromCache: boolean;
}

// ====== CORE ALT FUNCTIONS ======

/**
 * Get all common addresses that should be included in ALT for maximum compression
 * These are addresses that appear frequently in bridge transactions
 */
function getCommonAddresses(remoteEid: number): PublicKey[] {
  const programPk = new PublicKey(BRIDGE_CONFIG.SOLANA.PROGRAM_ID);
  const oftStorePk = new PublicKey(BRIDGE_CONFIG.SOLANA.OFT_STORE);
  
  // Calculate peer PDA for the specific destination chain
  const [peerPda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("Peer", "utf8"),
      oftStorePk.toBuffer(),
      Buffer.from([0, 0, Math.floor(remoteEid / 256), remoteEid % 256]), // EID in big endian
    ],
    programPk
  );
  
  return [
    // Core program addresses
    programPk,
    oftStorePk,
    new PublicKey(BRIDGE_CONFIG.SOLANA.TOKEN_MINT),
    new PublicKey(BRIDGE_CONFIG.SOLANA.TOKEN_ESCROW),
    
    // Standard Solana programs
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
    
    // Destination-specific addresses
    peerPda,
  ];
}

/**
 * Create ALT instructions (without executing them)
 * Returns the instructions needed to create and populate an ALT
 */
async function createALTInstructions(
  connection: Connection,
  payer: PublicKey,
  remoteEid: number
): Promise<ALTCreationResult> {
  console.log("🔧 Preparing ALT creation instructions...");
  
  // Get current slot for ALT creation
  const slot = await connection.getSlot();
  
  // Create the lookup table creation instruction
  const [createInstruction, lookupTableAddress] = 
    AddressLookupTableProgram.createLookupTable({
      authority: payer,
      payer: payer,
      recentSlot: slot,
    });
  
  // Get all addresses to include in the ALT
  const commonAddresses = getCommonAddresses(remoteEid);
  
  // Create the extend instruction to add addresses
  const extendInstruction = AddressLookupTableProgram.extendLookupTable({
    payer: payer,
    authority: payer,
    lookupTable: lookupTableAddress,
    addresses: commonAddresses,
  });

  console.log(`📦 ALT will include ${commonAddresses.length} addresses for compression`);
  console.log(`📍 ALT address: ${lookupTableAddress.toBase58()}`);
  
  return {
    lookupTableAddress,
    createInstruction,
    extendInstruction,
  };
}

// ====== CACHE MANAGEMENT ======

/**
 * Generate cache key for ALT based on wallet and destination
 */
function getALTCacheKey(walletPubkey: string, remoteEid: number): string {
  return generateCacheKey(BRIDGE_CONFIG.ALT_CACHE.PREFIX, walletPubkey, remoteEid.toString());
}

/**
 * Retrieve cached ALT if valid and still exists on-chain
 */
async function getCachedALT(
  connection: Connection,
  walletPubkey: string,
  remoteEid: number
): Promise<AddressLookupTableAccount | null> {
  try {
    const cacheKey = getALTCacheKey(walletPubkey, remoteEid);
    const cachedData = localStorage.getItem(cacheKey);
    
    if (!cachedData) {
      console.log("📭 No cached ALT found");
      return null;
    }
    
    const cached: CachedALT = JSON.parse(cachedData);
    
    // Check if cache is still valid (not expired)
    if (!isCacheValid(cached.timestamp, BRIDGE_CONFIG.ALT_CACHE.EXPIRY)) {
      console.log("⏰ Cached ALT expired, removing from cache");
      localStorage.removeItem(cacheKey);
      return null;
    }
    
    // Verify ALT still exists on-chain and is usable
    const lookupTableAccount = await connection.getAddressLookupTable(
      new PublicKey(cached.address)
    );
    
    if (lookupTableAccount.value) {
      console.log(
        `✅ Using cached ALT: ${cached.address.slice(0,8)}... ` +
        `(${lookupTableAccount.value.state.addresses.length} addresses, ` +
        `cached ${Math.round((Date.now() - cached.timestamp) / (1000 * 60 * 60))} hours ago)`
      );
      return lookupTableAccount.value;
    } else {
      // ALT no longer exists on-chain, remove from cache
      console.log("🗑️ Cached ALT no longer exists on-chain, removing from cache");
      localStorage.removeItem(cacheKey);
      return null;
    }
  } catch (error) {
    console.warn("⚠️ Failed to retrieve cached ALT:", error);
    return null;
  }
}

/**
 * Cache ALT information for future use
 */
function cacheALT(
  walletPubkey: string,
  remoteEid: number,
  altAddress: PublicKey,
  addressCount: number
): void {
  try {
    const cacheKey = getALTCacheKey(walletPubkey, remoteEid);
    const cached: CachedALT = {
      address: altAddress.toBase58(),
      timestamp: Date.now(),
      remoteEid,
      addressCount,
    };
    
    localStorage.setItem(cacheKey, JSON.stringify(cached));
    
    console.log(
      `💾 ALT cached: ${altAddress.toBase58().slice(0,8)}... ` +
      `(${addressCount} addresses, expires in 24h)`
    );
  } catch (error) {
    console.warn("⚠️ Failed to cache ALT (continuing anyway):", error);
  }
}

// ====== MAIN ALT MANAGER ======

/**
 * Get existing ALT from on-chain address
 * Used when we know the ALT address but need to retrieve the account
 */
export async function getExistingALT(
  connection: Connection,
  lookupTableAddress: PublicKey
): Promise<AddressLookupTableAccount | null> {
  try {
    const lookupTableAccount = await connection.getAddressLookupTable(lookupTableAddress);
    
    if (lookupTableAccount.value) {
      console.log(
        `✅ ALT retrieved: ${lookupTableAddress.toBase58().slice(0,8)}... ` +
        `(${lookupTableAccount.value.state.addresses.length} addresses)`
      );
      return lookupTableAccount.value;
    }
    
    return null;
  } catch (error) {
    console.warn("⚠️ Failed to retrieve ALT:", error);
    return null;
  }
}

/**
 * Create ALT creation instructions for a specific destination
 * This is a pure function that doesn't execute transactions
 */
export async function prepareALTCreation(
  connection: Connection,
  payer: PublicKey,
  remoteEid: number
): Promise<ALTCreationResult> {
  return createALTInstructions(connection, payer, remoteEid);
}

/**
 * Wait for ALT to become active after creation
 * ALTs need a few seconds to activate before they can be used
 */
export async function waitForALTActivation(
  connection: Connection,
  lookupTableAddress: PublicKey,
  timeoutMs: number = BRIDGE_CONFIG.TIMEOUTS.ALT_ACTIVATION
): Promise<AddressLookupTableAccount> {
  console.log(`⏳ Waiting for ALT activation (${timeoutMs}ms)...`);
  
  await new Promise(resolve => setTimeout(resolve, timeoutMs));
  
  const lookupTableAccount = await connection.getAddressLookupTable(lookupTableAddress);
  if (!lookupTableAccount.value) {
    throw new Error("ALT failed to activate within timeout period");
  }
  
  console.log("✅ ALT activated and ready for use");
  return lookupTableAccount.value;
}

/**
 * Complete ALT management: get cached or prepare for creation
 * This is the main function other modules should use
 */
export async function manageALT(
  connection: Connection,
  walletPubkey: PublicKey,
  remoteEid: number
): Promise<{
  alt?: AddressLookupTableAccount;
  needsCreation: boolean;
  instructions?: ALTCreationResult;
}> {
  console.log(`🔍 Managing ALT for destination EID: ${remoteEid}`);
  
  // Try to get cached ALT first
  const cachedALT = await getCachedALT(connection, walletPubkey.toBase58(), remoteEid);
  
  if (cachedALT) {
    return {
      alt: cachedALT,
      needsCreation: false,
    };
  }
  
  // No valid cached ALT, prepare creation instructions
  console.log("🏗️ No cached ALT available, preparing creation instructions");
  const instructions = await prepareALTCreation(connection, walletPubkey, remoteEid);
  
  return {
    needsCreation: true,
    instructions,
  };
}

/**
 * Finalize ALT after successful creation
 * Call this after the ALT creation transaction is confirmed
 */
export async function finalizeALTCreation(
  connection: Connection,
  walletPubkey: PublicKey,
  lookupTableAddress: PublicKey,
  remoteEid: number
): Promise<AddressLookupTableAccount> {
  // Wait for activation
  const alt = await waitForALTActivation(connection, lookupTableAddress);
  
  // Cache for future use
  cacheALT(
    walletPubkey.toBase58(),
    remoteEid,
    lookupTableAddress,
    alt.state.addresses.length
  );
  
  return alt;
}

// ====== CACHE UTILITIES ======

/**
 * Clear all cached ALTs (useful for debugging or manual cleanup)
 */
export function clearALTCache(): void {
  const keys = Object.keys(localStorage);
  const altKeys = keys.filter(key => key.startsWith(BRIDGE_CONFIG.ALT_CACHE.PREFIX));
  
  altKeys.forEach(key => localStorage.removeItem(key));
  
  console.log(`🗑️ Cleared ${altKeys.length} cached ALTs`);
}

/**
 * Get information about all cached ALTs
 */
export function getCachedALTInfo(): CachedALT[] {
  const keys = Object.keys(localStorage);
  const altKeys = keys.filter(key => key.startsWith(BRIDGE_CONFIG.ALT_CACHE.PREFIX));
  
  return altKeys.map(key => {
    try {
      return JSON.parse(localStorage.getItem(key) || '{}') as CachedALT;
    } catch {
      return null;
    }
  }).filter(Boolean) as CachedALT[];
}