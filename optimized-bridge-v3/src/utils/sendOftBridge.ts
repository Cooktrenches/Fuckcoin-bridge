// src/utils/sendOftBridge.ts - OPTIMIZED VERSION
import { 
  Connection, 
  PublicKey, 
  AddressLookupTableProgram, 
  ComputeBudgetProgram,
  TransactionMessage,
  VersionedTransaction,
  TransactionInstruction,
  AddressLookupTableAccount
} from "@solana/web3.js";
import type { WalletContextState } from "@solana/wallet-adapter-react";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { walletAdapterIdentity } from "@metaplex-foundation/umi-signer-wallet-adapters";
import { publicKey, transactionBuilder } from "@metaplex-foundation/umi";
import { fromWeb3JsPublicKey } from "@metaplex-foundation/umi-web3js-adapters";
import { setComputeUnitLimit, setComputeUnitPrice } from "@metaplex-foundation/mpl-toolbox";
import { addressToBytes32 } from "@layerzerolabs/lz-v2-utilities";
import { oft } from "@layerzerolabs/oft-v2-solana-sdk";
import { fetchMint } from "@metaplex-foundation/mpl-toolbox";
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { some } from "@metaplex-foundation/umi";
import bs58 from "bs58";

// ====== SHARED CONFIGURATION ======
const BRIDGE_CONFIG = {
  PROGRAM_ID: process.env.NEXT_PUBLIC_SOLANA_PROGRAM_ADDRESS || "35HGYhkESo9uT8ni8ArAvhFKUtU4E8cgNKVEJJWe1SHK",
  OFT_STORE: process.env.NEXT_PUBLIC_SOLANA_OFT_STORE || "AkqcEt5JdaCzQsaZsAhpkXciJpW6UU1FnVUfmanfk7Fc",
  TOKEN_MINT: process.env.NEXT_PUBLIC_SOLANA_OFT_MINT_ADDRESS || "Cz75ZtjwgZmr5J1VDBRTm5ZybZvEFR5DEdb8hEy59pWq",
  TOKEN_ESCROW: process.env.NEXT_PUBLIC_SOLANA_ESCROW_ADDRESS || "4Np7RjDwJ2RJwgmaLsve91dhHKWMuU4wq17FNyqWkHoa",
  
  COMPUTE_UNITS: {
    SETUP: 150_000,
    BRIDGE: 150_000,
    MIN_PRICE: 400,
    MAX_PRICE: 2000
  },
  
  TIMEOUTS: {
    ALT_ACTIVATION: 5000,
    CONFIRMATION: 30000,
    RETRY_DELAY: 2000
  },
  
  SLIPPAGE: {
    DEFAULT: 2, // 2% consistent with EVM→Solana
    MIN: 1,
    MAX: 5
  },
  
  ALT_CACHE: {
    EXPIRY: 24 * 60 * 60 * 1000, // 24 hours
    PREFIX: 'oft_alt_'
  }
} as const;

// ====== INTERFACES ======
interface CachedALT {
  address: string;
  timestamp: number;
  remoteEid: number;
}

interface ComputeUnits {
  limit: number;
  price: number;
}

interface BridgeResult {
  setupTxHash?: string;
  bridgeTxHash: string;
  altAddress?: string;
  totalFeeSOL: number;
  estimatedArrivalTime: string;
}

// ====== UTILITY FUNCTIONS ======
function parseDecimalToUnits(amountUi: string, decimals: number): bigint {
  const [i, f = ""] = String(amountUi).trim().split(".");
  const frac = (f + "0".repeat(decimals)).slice(0, decimals);
  return BigInt((i || "0") + frac);
}

function getCacheKey(walletPubkey: string, remoteEid: number): string {
  return `${BRIDGE_CONFIG.ALT_CACHE.PREFIX}${walletPubkey}_${remoteEid}`;
}

// Get dynamic compute unit pricing based on network conditions
async function getOptimalComputeUnits(connection: Connection): Promise<ComputeUnits> {
  try {
    const recentFees = await connection.getRecentPrioritizationFees();
    const medianFee = recentFees.length > 0 ? 
      recentFees[Math.floor(recentFees.length / 2)].prioritizationFee : 
      BRIDGE_CONFIG.COMPUTE_UNITS.MIN_PRICE;
    
    const optimalPrice = Math.max(
      BRIDGE_CONFIG.COMPUTE_UNITS.MIN_PRICE,
      Math.min(medianFee * 1.1, BRIDGE_CONFIG.COMPUTE_UNITS.MAX_PRICE)
    );
    
    console.log(`💰 Dynamic compute pricing: ${optimalPrice} micro-lamports (median: ${medianFee})`);
    
    return {
      limit: BRIDGE_CONFIG.COMPUTE_UNITS.BRIDGE,
      price: Math.floor(optimalPrice)
    };
  } catch (error) {
    console.warn("⚠️ Failed to get dynamic pricing, using defaults:", error);
    return {
      limit: BRIDGE_CONFIG.COMPUTE_UNITS.BRIDGE,
      price: BRIDGE_CONFIG.COMPUTE_UNITS.MIN_PRICE
    };
  }
}

// Get common addresses for ALT compression
function getCommonAddresses(remoteEid: number): PublicKey[] {
  const programPk = new PublicKey(BRIDGE_CONFIG.PROGRAM_ID);
  const oftStorePk = new PublicKey(BRIDGE_CONFIG.OFT_STORE);
  
  const [peerPda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("Peer", "utf8"),
      oftStorePk.toBuffer(),
      Buffer.from([0, 0, Math.floor(remoteEid / 256), remoteEid % 256]),
    ],
    programPk
  );
  
  return [
    programPk,
    oftStorePk,
    new PublicKey(BRIDGE_CONFIG.TOKEN_MINT),
    new PublicKey(BRIDGE_CONFIG.TOKEN_ESCROW),
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
    peerPda,
  ];
}

// ====== ALT MANAGEMENT ======
async function getCachedALT(
  connection: Connection, 
  walletPubkey: string, 
  remoteEid: number
): Promise<AddressLookupTableAccount | null> {
  try {
    const cacheKey = getCacheKey(walletPubkey, remoteEid);
    const cachedData = localStorage.getItem(cacheKey);
    
    if (!cachedData) return null;
    
    const cached: CachedALT = JSON.parse(cachedData);
    
    // Check expiry
    if (Date.now() - cached.timestamp > BRIDGE_CONFIG.ALT_CACHE.EXPIRY) {
      localStorage.removeItem(cacheKey);
      return null;
    }
    
    // Verify ALT still exists and is valid
    const lookupTableAccount = await connection.getAddressLookupTable(new PublicKey(cached.address));
    
    if (lookupTableAccount.value) {
      console.log(`✅ Using cached ALT: ${cached.address.slice(0,8)}... (${lookupTableAccount.value.state.addresses.length} addresses)`);
      return lookupTableAccount.value;
    } else {
      // ALT no longer exists, remove from cache
      localStorage.removeItem(cacheKey);
      return null;
    }
  } catch (error) {
    console.warn("⚠️ Failed to retrieve cached ALT:", error);
    return null;
  }
}

async function createAndCacheALT(
  connection: Connection,
  payer: PublicKey,
  wallet: any,
  remoteEid: number
): Promise<{ lookupTableAddress: PublicKey; setupTxHash: string }> {
  console.log("🔧 Creating new optimized ALT...");
  
  const slot = await connection.getSlot();
  const [createInstruction, lookupTableAddress] = 
    AddressLookupTableProgram.createLookupTable({
      authority: payer,
      payer: payer,
      recentSlot: slot,
    });
  
  const commonAddresses = getCommonAddresses(remoteEid);
  const extendInstruction = AddressLookupTableProgram.extendLookupTable({
    payer: payer,
    authority: payer,
    lookupTable: lookupTableAddress,
    addresses: commonAddresses,
  });

  const computeConfig = await getOptimalComputeUnits(connection);
  const setupInstructions: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: BRIDGE_CONFIG.COMPUTE_UNITS.SETUP }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: computeConfig.price }),
    createInstruction,
    extendInstruction,
  ];
  
  const setupTxHash = await executeV0Transaction(
    connection,
    payer,
    setupInstructions,
    undefined,
    wallet,
    "ALT Setup"
  );
  
  // Cache the new ALT
  const cacheKey = getCacheKey(payer.toBase58(), remoteEid);
  const cached: CachedALT = {
    address: lookupTableAddress.toBase58(),
    timestamp: Date.now(),
    remoteEid
  };
  localStorage.setItem(cacheKey, JSON.stringify(cached));
  
  console.log(`📦 ALT cached: ${lookupTableAddress.toBase58().slice(0,8)}...`);
  
  return { lookupTableAddress, setupTxHash };
}

async function getOrCreateALT(
  connection: Connection,
  payer: PublicKey,
  wallet: any,
  remoteEid: number
): Promise<{ alt: AddressLookupTableAccount; setupTxHash?: string }> {
  // Try to get cached ALT first
  const cachedALT = await getCachedALT(connection, payer.toBase58(), remoteEid);
  
  if (cachedALT) {
    return { alt: cachedALT };
  }
  
  // Create new ALT if none cached or invalid
  const { lookupTableAddress, setupTxHash } = await createAndCacheALT(
    connection, 
    payer, 
    wallet, 
    remoteEid
  );
  
  // Wait for ALT activation
  console.log(`⏳ Waiting for ALT activation (${BRIDGE_CONFIG.TIMEOUTS.ALT_ACTIVATION}ms)...`);
  await new Promise(resolve => setTimeout(resolve, BRIDGE_CONFIG.TIMEOUTS.ALT_ACTIVATION));
  
  // Retrieve the activated ALT
  const lookupTableAccount = await connection.getAddressLookupTable(lookupTableAddress);
  if (!lookupTableAccount.value) {
    throw new Error("Failed to activate ALT");
  }
  
  return { 
    alt: lookupTableAccount.value, 
    setupTxHash 
  };
}

// ====== TRANSACTION EXECUTION ======
async function executeV0Transaction(
  connection: Connection,
  payer: PublicKey,
  instructions: TransactionInstruction[],
  lookupTableAccount?: AddressLookupTableAccount,
  wallet?: any,
  description: string = "Transaction"
): Promise<string> {
  console.log(`🎯 Executing ${description}...`);
  
  const maxRetries = 3;
  let lastError: Error | null = null;
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const { blockhash } = await connection.getLatestBlockhash();
      
      const messageV0 = new TransactionMessage({
        payerKey: payer,
        recentBlockhash: blockhash,
        instructions: instructions,
      }).compileToV0Message(lookupTableAccount ? [lookupTableAccount] : []);
      
      const transactionV0 = new VersionedTransaction(messageV0);
      
      if (!wallet?.signTransaction) {
        throw new Error("Wallet signature required");
      }
      
      const signedTx = await wallet.signTransaction(transactionV0);
      
      const txid = await connection.sendTransaction(signedTx, {
        skipPreflight: false,
        maxRetries: 2,
      });
      
      await connection.confirmTransaction(txid, 'confirmed');
      
      console.log(`✅ ${description} confirmed: ${txid}`);
      return txid;
      
    } catch (error: any) {
      lastError = error;
      console.warn(`⚠️ ${description} attempt ${attempt}/${maxRetries} failed:`, error.message);
      
      if (attempt < maxRetries) {
        console.log(`⏳ Retrying in ${BRIDGE_CONFIG.TIMEOUTS.RETRY_DELAY}ms...`);
        await new Promise(resolve => setTimeout(resolve, BRIDGE_CONFIG.TIMEOUTS.RETRY_DELAY));
      }
    }
  }
  
  throw new Error(`${description} failed after ${maxRetries} attempts: ${lastError?.message}`);
}

// ====== UMI TO WEB3.JS CONVERSION ======
async function convertUmiToWeb3Instruction(
  umiInstruction: any,
  umi: any,
  accounts: {
    programId: PublicKey;
    signer: PublicKey;
    peer: PublicKey;
    oftStore: PublicKey;
    tokenSource: PublicKey;
    tokenEscrow: PublicKey;
    tokenMint: PublicKey;
    tokenProgram: PublicKey;
    eventAuthority: PublicKey;
    program: PublicKey;
  }
): Promise<TransactionInstruction> {
  try {
    const instructionData = umiInstruction.instruction ? 
      umiInstruction.instruction.data : 
      umiInstruction.data;
    
    const keys = [
      { pubkey: accounts.signer, isSigner: true, isWritable: false },
      { pubkey: accounts.peer, isSigner: false, isWritable: true },
      { pubkey: accounts.oftStore, isSigner: false, isWritable: true },
      { pubkey: accounts.tokenSource, isSigner: false, isWritable: true },
      { pubkey: accounts.tokenEscrow, isSigner: false, isWritable: true },
      { pubkey: accounts.tokenMint, isSigner: false, isWritable: true },
      { pubkey: accounts.tokenProgram, isSigner: false, isWritable: false },
      { pubkey: accounts.eventAuthority, isSigner: false, isWritable: false },
      { pubkey: accounts.program, isSigner: false, isWritable: false },
    ];
    
    return new TransactionInstruction({
      keys,
      programId: accounts.programId,
      data: Buffer.from(instructionData || []),
    });
    
  } catch (error) {
    console.error("⛔ Failed to convert UMI instruction:", error);
    throw error;
  }
}

// ====== VALIDATION FUNCTIONS ======
async function validateBridgePrerequisites(
  connection: Connection,
  wallet: WalletContextState,
  amountUi: string
): Promise<{ tokenAccountPk: PublicKey; decimals: number }> {
  if (!connection) throw new Error("Connection missing");
  if (!wallet?.publicKey) throw new Error("Wallet not connected");
  
  const mintPk = new PublicKey(BRIDGE_CONFIG.TOKEN_MINT);
  
  // Get token account
  const tokenAccountPk = getAssociatedTokenAddressSync(
    mintPk,
    wallet.publicKey,
    false,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  
  // Verify token account exists
  const tokenAccountInfo = await connection.getAccountInfo(tokenAccountPk);
  if (!tokenAccountInfo) {
    throw new Error(`Token account does not exist: ${tokenAccountPk.toBase58()}`);
  }
  
  // Check SOL balance for fees
  const solBalance = await connection.getBalance(wallet.publicKey);
  if (solBalance < 10000000) { // 0.01 SOL minimum
    throw new Error("Insufficient SOL balance for transaction fees (minimum 0.01 SOL required)");
  }
  
  // Get token decimals
  const umi = createUmi(connection.rpcEndpoint);
  const decimals = (await fetchMint(umi, fromWeb3JsPublicKey(mintPk))).decimals;
  
  console.log("✅ Prerequisites validated:", {
    tokenAccount: tokenAccountPk.toBase58(),
    solBalance: (solBalance / 1e9).toFixed(4) + " SOL",
    decimals
  });
  
  return { tokenAccountPk, decimals };
}

// ====== MAIN BRIDGE FUNCTION ======
async function executeBridgeWithOptimizations(
  connection: Connection,
  wallet: WalletContextState,
  amountUi: string,
  toAddress: `0x${string}`,
  tokenDecimals: number,
  remoteEid: number
): Promise<BridgeResult> {
  console.log("🌉 Starting optimized bridge execution...");
  
  // Setup UMI
  const umi = createUmi(connection.rpcEndpoint);
  umi.use(walletAdapterIdentity(wallet));
  const umiWalletSigner = umi.identity;
  
  // Validate prerequisites
  const { tokenAccountPk, decimals } = await validateBridgePrerequisites(
    connection, 
    wallet, 
    amountUi
  );
  
  // Calculate amounts with slippage protection
  const amountUnits = parseDecimalToUnits(amountUi, decimals);
  const minAmountUnits = (amountUnits * BigInt(100 - BRIDGE_CONFIG.SLIPPAGE.DEFAULT)) / 100n;
  
  console.log("💰 Bridge amounts:", {
    amount: amountUi,
    amountUnits: amountUnits.toString(),
    minAmountUnits: minAmountUnits.toString(),
    slippage: `${BRIDGE_CONFIG.SLIPPAGE.DEFAULT}%`
  });
  
  // Get LayerZero quote
  const recipient = addressToBytes32(toAddress);
  const { nativeFee } = await oft.quote(
    umi.rpc,
    {
      payer: umiWalletSigner.publicKey,
      tokenMint: fromWeb3JsPublicKey(new PublicKey(BRIDGE_CONFIG.TOKEN_MINT)),
      tokenEscrow: fromWeb3JsPublicKey(new PublicKey(BRIDGE_CONFIG.TOKEN_ESCROW)),
    },
    {
      payInLzToken: false,
      to: Buffer.from(recipient),
      dstEid: remoteEid,
      amountLd: amountUnits,
      minAmountLd: minAmountUnits,
      options: Buffer.alloc(0),
      composeMsg: undefined,
    },
    { oft: publicKey(BRIDGE_CONFIG.PROGRAM_ID) }
  );
  
  console.log("💸 LayerZero fee:", (Number(nativeFee) / 1e9).toFixed(6), "SOL");
  
  // Get or create ALT (with caching!)
  const payerPk = new PublicKey(umiWalletSigner.publicKey);
  const { alt, setupTxHash } = await getOrCreateALT(connection, payerPk, wallet, remoteEid);
  
  // Create bridge instruction
  const ix = await oft.send(
    umi.rpc,
    {
      payer: umiWalletSigner,
      tokenMint: fromWeb3JsPublicKey(new PublicKey(BRIDGE_CONFIG.TOKEN_MINT)),
      tokenEscrow: fromWeb3JsPublicKey(new PublicKey(BRIDGE_CONFIG.TOKEN_ESCROW)),
      tokenSource: fromWeb3JsPublicKey(tokenAccountPk),
    },
    {
      to: Buffer.from(recipient),
      dstEid: remoteEid,
      amountLd: amountUnits,
      minAmountLd: minAmountUnits,
      options: Buffer.alloc(0),
      composeMsg: undefined,
      nativeFee: nativeFee,
    },
    { oft: publicKey(BRIDGE_CONFIG.PROGRAM_ID) }
  );
  
  // Convert to web3.js instruction
  const programPk = new PublicKey(BRIDGE_CONFIG.PROGRAM_ID);
  const oftStorePk = new PublicKey(BRIDGE_CONFIG.OFT_STORE);
  
  const [peerPda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("Peer", "utf8"),
      oftStorePk.toBuffer(),
      Buffer.from([0, 0, Math.floor(remoteEid / 256), remoteEid % 256]),
    ],
    programPk
  );
  
  const web3Instruction = await convertUmiToWeb3Instruction(ix, umi, {
    programId: programPk,
    signer: payerPk,
    peer: peerPda,
    oftStore: oftStorePk,
    tokenSource: tokenAccountPk,
    tokenEscrow: new PublicKey(BRIDGE_CONFIG.TOKEN_ESCROW),
    tokenMint: new PublicKey(BRIDGE_CONFIG.TOKEN_MINT),
    tokenProgram: TOKEN_PROGRAM_ID,
    eventAuthority: programPk,
    program: programPk,
  });
  
  // Execute bridge transaction with dynamic compute units
  const computeConfig = await getOptimalComputeUnits(connection);
  const bridgeInstructions: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: computeConfig.limit }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: computeConfig.price }),
    web3Instruction,
  ];
  
  const bridgeTxHash = await executeV0Transaction(
    connection,
    payerPk,
    bridgeInstructions,
    alt,
    wallet,
    "Bridge Transaction"
  );
  
  const totalFeeSOL = (Number(nativeFee) / 1e9) + (computeConfig.limit * computeConfig.price / 1e9);
  const estimatedArrivalTime = "1-10 minutes";
  
  return {
    setupTxHash,
    bridgeTxHash,
    altAddress: alt.key.toBase58(),
    totalFeeSOL,
    estimatedArrivalTime
  };
}

// ====== EXPORTED MAIN FUNCTION ======
export async function sendOftBridge({ 
  connection, 
  wallet, 
  amountUi, 
  toAddress, 
  tokenDecimals = 9, 
  remoteEid 
}: {
  connection: Connection;
  wallet: WalletContextState;
  amountUi: string;
  toAddress: `0x${string}`;
  tokenDecimals?: number;
  remoteEid: number;
}): Promise<string> {
  console.log("🚀 Starting optimized OFT bridge...");
  console.log("📋 Parameters:", { 
    amountUi, 
    toAddress, 
    tokenDecimals,
    remoteEid,
    wallet: wallet.publicKey?.toBase58()
  });

  try {
    const result = await executeBridgeWithOptimizations(
      connection,
      wallet,
      amountUi,
      toAddress,
      tokenDecimals,
      remoteEid
    );
    
    console.log("✅ Bridge completed successfully!");
    console.log("📊 Transaction Summary:", {
      setupTx: result.setupTxHash ? `https://solscan.io/tx/${result.setupTxHash}` : "Used cached ALT",
      bridgeTx: `https://solscan.io/tx/${result.bridgeTxHash}`,
      layerZero: `https://layerzeroscan.com/tx/${result.bridgeTxHash}`,
      altAddress: result.altAddress,
      totalFee: `${result.totalFeeSOL.toFixed(6)} SOL`,
      eta: result.estimatedArrivalTime
    });
    
    return result.bridgeTxHash;
    
  } catch (error: any) {
    console.error("⛔ Bridge failed:", error);
    
    // Enhanced error reporting
    if (error.message.includes("Token account does not exist")) {
      throw new Error("You need to create a token account first. Please ensure you have FUCKCOIN tokens in your wallet.");
    } else if (error.message.includes("Insufficient SOL balance")) {
      throw new Error("Insufficient SOL for transaction fees. Please add at least 0.01 SOL to your wallet.");
    } else if (error.message.includes("Failed to activate ALT")) {
      throw new Error("Address Lookup Table creation failed. Please try again or contact support.");
    }
    
    throw error;
  }
}