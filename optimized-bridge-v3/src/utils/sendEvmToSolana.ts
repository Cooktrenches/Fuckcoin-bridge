// src/utils/sendEvmToSolana.ts - OPTIMIZED VERSION
import { ethers } from "ethers";
import { 
  BRIDGE_CONFIG,
  solanaAddressToBytes32,
  isValidSolanaAddress,
  isValidEvmAddress,
  validateBridgeAmount,
  calculateMinAmountWithSlippage,
  parseDecimalToUnits,
  enhanceErrorMessage,
  logBridgeOperation,
  getExplorerUrl,
  getEstimatedArrivalTime,
  formatSolAmount,
} from "../shared";

// ====== CONSTANTS ======
const OFT_ABI = [
  "function send(tuple(uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) _sendParam, tuple(uint256 nativeFee, uint256 lzTokenFee) _fee, address _refundAddress) payable returns (tuple(bytes32 guid, uint256 nonce, tuple(uint256 nativeFee, uint256 lzTokenFee) fee))",
  "function quoteSend(tuple(uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) _sendParam, bool _payInLzToken) view returns (tuple(uint256 nativeFee, uint256 lzTokenFee))",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function name() view returns (string)",
  "function symbol() view returns (string)"
];

// ====== INTERFACES ======
export interface EvmToSolanaBridgeParams {
  provider: ethers.providers.Web3Provider;
  tokenAddress: string;
  fromAddress: string;
  toSolanaAddress: string;
  amountUI: string;
  network: "ethereum" | "base";
  slippagePercent?: number;
}

interface BridgePreparation {
  contract: ethers.Contract;
  decimals: number;
  amountLD: ethers.BigNumber;
  minAmountLD: ethers.BigNumber;
  toBytes32: string;
  sendParam: any;
  feeQuote: any;
}

interface BridgeResult {
  txHash: string;
  explorerUrl: string;
  layerZeroUrl: string;
  estimatedArrival: string;
  fees: {
    gas: string;
    layerZero: string;
    total: string;
  };
  amount: {
    sent: string;
    minimum: string;
    slippage: string;
  };
}

// ====== VALIDATION FUNCTIONS ======
async function validateEvmBridgePrerequisites(
  provider: ethers.providers.Web3Provider,
  tokenAddress: string,
  fromAddress: string,
  toSolanaAddress: string,
  amountUI: string,
  network: "ethereum" | "base"
): Promise<void> {
  console.log("🔍 Validating EVM bridge prerequisites...");
  
  // Basic input validation
  if (!provider) throw new Error("Provider is required");
  if (!tokenAddress || !isValidEvmAddress(tokenAddress)) {
    throw new Error(`Invalid token contract address: ${tokenAddress}`);
  }
  if (!fromAddress || !isValidEvmAddress(fromAddress)) {
    throw new Error(`Invalid sender address: ${fromAddress}`);
  }
  if (!toSolanaAddress || !isValidSolanaAddress(toSolanaAddress)) {
    throw new Error(`Invalid Solana destination address: ${toSolanaAddress}`);
  }
  
  validateBridgeAmount(amountUI);
  
  // Network validation
  const validNetworks = ["ethereum", "base"];
  if (!validNetworks.includes(network)) {
    throw new Error(`Unsupported network: ${network}. Supported: ${validNetworks.join(", ")}`);
  }
  
  // Check network connection
  try {
    await provider.getNetwork();
  } catch (error) {
    throw new Error("Failed to connect to blockchain network. Please check your connection.");
  }
  
  // Check if sender has ETH for gas
  const ethBalance = await provider.getBalance(fromAddress);
  const minEthRequired = ethers.utils.parseEther("0.01"); // 0.01 ETH minimum
  if (ethBalance.lt(minEthRequired)) {
    throw new Error(
      `Insufficient ETH for gas fees. Required: 0.01 ETH, ` +
      `Current: ${ethers.utils.formatEther(ethBalance)} ETH`
    );
  }
  
  console.log("✅ Prerequisites validated:", {
    network,
    ethBalance: ethers.utils.formatEther(ethBalance) + " ETH",
    fromAddress: fromAddress.slice(0, 8) + "...",
    toSolanaAddress: toSolanaAddress.slice(0, 8) + "...",
  });
}

// ====== CONTRACT INTERACTION ======
async function prepareContractInteraction(
  provider: ethers.providers.Web3Provider,
  tokenAddress: string,
  fromAddress: string,
  toSolanaAddress: string,
  amountUI: string,
  slippagePercent: number = BRIDGE_CONFIG.SLIPPAGE.DEFAULT
): Promise<BridgePreparation> {
  console.log("🔧 Preparing contract interaction...");
  
  const signer = provider.getSigner();
  const contract = new ethers.Contract(tokenAddress, OFT_ABI, signer);
  
  // Get token information
  const [decimals, name, symbol, balance] = await Promise.all([
    contract.decimals(),
    contract.name().catch(() => "Unknown"),
    contract.symbol().catch(() => "Unknown"),
    contract.balanceOf(fromAddress),
  ]);
  
  console.log("📋 Token info:", {
    name,
    symbol,
    decimals,
    balance: ethers.utils.formatUnits(balance, decimals),
  });
  
  // Convert amounts
  const amountLD = ethers.utils.parseUnits(amountUI, decimals);
  
  // Check token balance
  if (balance.lt(amountLD)) {
    throw new Error(
      `Insufficient token balance. Required: ${amountUI} ${symbol}, ` +
      `Available: ${ethers.utils.formatUnits(balance, decimals)} ${symbol}`
    );
  }
  
  // Calculate minimum amount with slippage protection
  const amountBigInt = parseDecimalToUnits(amountUI, decimals);
  const minAmountBigInt = calculateMinAmountWithSlippage(amountBigInt, slippagePercent);
  const minAmountLD = ethers.BigNumber.from(minAmountBigInt.toString());
  
  // Convert Solana address to bytes32
  const toBytes32 = solanaAddressToBytes32(toSolanaAddress);
  
  console.log("💰 Amount calculation:", {
    amount: amountUI + " " + symbol,
    amountLD: amountLD.toString(),
    minAmountLD: minAmountLD.toString(),
    slippage: `${slippagePercent}%`,
    destination: toBytes32,
  });
  
  // Prepare bridge parameters
  const sendParam = {
    dstEid: BRIDGE_CONFIG.EIDs.SOLANA,
    to: toBytes32,
    amountLD: amountLD,
    minAmountLD: minAmountLD,
    extraOptions: "0x", // Default options (can be customized for gas limits)
    composeMsg: "0x",   // No message composition
    oftCmd: "0x"        // No OFT command
  };
  
  // Get fee quote
  console.log("💸 Getting LayerZero fee quote...");
  const feeQuote = await contract.quoteSend(sendParam, false); // false = pay in native token
  
  console.log("📊 Fee quote:", {
    nativeFee: ethers.utils.formatEther(feeQuote.nativeFee) + " ETH",
    lzTokenFee: ethers.utils.formatEther(feeQuote.lzTokenFee) + " LZ",
  });
  
  return {
    contract,
    decimals,
    amountLD,
    minAmountLD,
    toBytes32,
    sendParam,
    feeQuote,
  };
}

// ====== APPROVAL MANAGEMENT ======
async function ensureTokenApproval(
  contract: ethers.Contract,
  fromAddress: string,
  tokenAddress: string,
  amountLD: ethers.BigNumber
): Promise<string | null> {
  console.log("🔓 Checking token approval...");
  
  const currentAllowance = await contract.allowance(fromAddress, tokenAddress);
  
  if (currentAllowance.gte(amountLD)) {
    console.log("✅ Sufficient approval already exists");
    return null;
  }
  
  console.log("📝 Approval required, submitting approval transaction...");
  
  try {
    // Approve exact amount plus small buffer to avoid rounding issues
    const approvalAmount = amountLD.mul(105).div(100); // 5% buffer
    const approveTx = await contract.approve(tokenAddress, approvalAmount);
    
    console.log("⏳ Waiting for approval confirmation...");
    const approvalReceipt = await approveTx.wait();
    
    console.log("✅ Approval confirmed:", {
      txHash: approvalReceipt.transactionHash.slice(0, 8) + "...",
      gasUsed: approvalReceipt.gasUsed.toString(),
    });
    
    return approvalReceipt.transactionHash;
    
  } catch (error: any) {
    if (error.message.includes("User denied")) {
      throw new Error("Approval transaction was cancelled by user");
    }
    throw new Error(`Approval failed: ${enhanceErrorMessage(error)}`);
  }
}

// ====== BRIDGE EXECUTION ======
async function executeBridgeTransaction(
  preparation: BridgePreparation,
  fromAddress: string,
  network: "ethereum" | "base"
): Promise<{ receipt: ethers.providers.TransactionReceipt; gasUsed: ethers.BigNumber }> {
  console.log("🚀 Executing bridge transaction...");
  
  const { contract, sendParam, feeQuote } = preparation;
  
  try {
    // Estimate gas with buffer
    const estimatedGas = await contract.estimateGas.send(
      sendParam,
      feeQuote,
      fromAddress,
      { value: feeQuote.nativeFee }
    );
    
    const gasLimit = estimatedGas.mul(120).div(100); // 20% buffer
    
    console.log("⛽ Gas estimation:", {
      estimated: estimatedGas.toString(),
      limit: gasLimit.toString(),
      buffer: "20%",
    });
    
    // Execute bridge transaction
    const bridgeTx = await contract.send(
      sendParam,
      feeQuote,
      fromAddress, // refund address
      {
        value: feeQuote.nativeFee,
        gasLimit: gasLimit,
      }
    );
    
    console.log("📡 Bridge transaction submitted:", bridgeTx.hash.slice(0, 8) + "...");
    console.log("⏳ Waiting for confirmation...");
    
    const receipt = await bridgeTx.wait();
    
    if (receipt.status !== 1) {
      throw new Error("Bridge transaction failed on-chain");
    }
    
    console.log("✅ Bridge transaction confirmed!");
    
    return {
      receipt,
      gasUsed: receipt.gasUsed,
    };
    
  } catch (error: any) {
    if (error.message.includes("User denied")) {
      throw new Error("Bridge transaction was cancelled by user");
    }
    if (error.message.includes("insufficient funds")) {
      throw new Error("Insufficient ETH for gas fees or token balance too low");
    }
    if (error.message.includes("execution reverted")) {
      throw new Error("Transaction failed: Contract execution reverted. Please check token balance and approvals.");
    }
    
    throw new Error(`Bridge transaction failed: ${enhanceErrorMessage(error)}`);
  }
}

// ====== RESULT FORMATTING ======
function formatBridgeResult(
  receipt: ethers.providers.TransactionReceipt,
  gasUsed: ethers.BigNumber,
  preparation: BridgePreparation,
  network: "ethereum" | "base",
  approvalTxHash?: string
): BridgeResult {
  const { feeQuote, amountLD, minAmountLD, decimals } = preparation;
  
  // Calculate fees
  const gasPrice = receipt.effectiveGasPrice || receipt.gasPrice || ethers.BigNumber.from(0);
  const gasFee = gasUsed.mul(gasPrice);
  const totalFee = gasFee.add(feeQuote.nativeFee);
  
  // Format amounts
  const sentAmount = ethers.utils.formatUnits(amountLD, decimals);
  const minimumAmount = ethers.utils.formatUnits(minAmountLD, decimals);
  const slippagePercent = amountLD.sub(minAmountLD).mul(100).div(amountLD);
  
  // Generate URLs
  const explorerUrl = getExplorerUrl(
    network === "ethereum" ? "ETHEREUM" : "BASE",
    receipt.transactionHash
  );
  const layerZeroUrl = getExplorerUrl("LAYERZERO", receipt.transactionHash);
  
  const result: BridgeResult = {
    txHash: receipt.transactionHash,
    explorerUrl,
    layerZeroUrl,
    estimatedArrival: getEstimatedArrivalTime("EVM_TO_SOLANA"),
    fees: {
      gas: ethers.utils.formatEther(gasFee) + " ETH",
      layerZero: ethers.utils.formatEther(feeQuote.nativeFee) + " ETH",
      total: ethers.utils.formatEther(totalFee) + " ETH",
    },
    amount: {
      sent: sentAmount,
      minimum: minimumAmount,
      slippage: slippagePercent.toString() + "%",
    },
  };
  
  // Log comprehensive results
  console.log("✅ Bridge completed successfully!");
  console.log("📊 Transaction Summary:");
  console.log(`   🔗 Explorer: ${explorerUrl}`);
  console.log(`   🌐 LayerZero: ${layerZeroUrl}`);
  if (approvalTxHash) {
    const approvalUrl = getExplorerUrl(
      network === "ethereum" ? "ETHEREUM" : "BASE",
      approvalTxHash
    );
    console.log(`   ✅ Approval: ${approvalUrl}`);
  }
  console.log(`   💰 Amount: ${sentAmount} (minimum: ${minimumAmount})`);
  console.log(`   💸 Total fees: ${result.fees.total}`);
  console.log(`   ⏰ ETA: ${result.estimatedArrival}`);
  
  return result;
}

// ====== MAIN BRIDGE FUNCTION ======
export async function sendEvmToSolana({
  provider,
  tokenAddress,
  fromAddress,
  toSolanaAddress,
  amountUI,
  network,
  slippagePercent = BRIDGE_CONFIG.SLIPPAGE.DEFAULT
}: EvmToSolanaBridgeParams): Promise<string> {
  console.log("🌉 Starting optimized EVM → Solana bridge...");
  
  // Log operation for debugging
  logBridgeOperation("EVM_TO_SOLANA", {
    amount: amountUI,
    from: fromAddress,
    to: toSolanaAddress,
    sourceChain: network.toUpperCase(),
    destinationChain: "SOLANA",
  });
  
  try {
    // Step 1: Validate all prerequisites
    await validateEvmBridgePrerequisites(
      provider,
      tokenAddress,
      fromAddress,
      toSolanaAddress,
      amountUI,
      network
    );
    
    // Step 2: Prepare contract interaction
    const preparation = await prepareContractInteraction(
      provider,
      tokenAddress,
      fromAddress,
      toSolanaAddress,
      amountUI,
      slippagePercent
    );
    
    // Step 3: Ensure token approval
    const approvalTxHash = await ensureTokenApproval(
      preparation.contract,
      fromAddress,
      tokenAddress,
      preparation.amountLD
    );
    
    // Step 4: Execute bridge transaction
    const { receipt, gasUsed } = await executeBridgeTransaction(
      preparation,
      fromAddress,
      network
    );
    
    // Step 5: Format and return results
    const result = formatBridgeResult(
      receipt,
      gasUsed,
      preparation,
      network,
      approvalTxHash || undefined
    );
    
    return result.txHash;
    
  } catch (error: any) {
    console.error("⛔ EVM → Solana bridge failed:", error);
    
    // Enhanced error reporting with specific guidance
    const enhancedMessage = enhanceErrorMessage(error);
    throw new Error(enhancedMessage);
  }
}

// ====== ADDITIONAL UTILITIES ======

/**
 * Get token information for display purposes
 */
export async function getTokenInfo(
  provider: ethers.providers.Web3Provider,
  tokenAddress: string
): Promise<{
  name: string;
  symbol: string;
  decimals: number;
  totalSupply: string;
}> {
  const contract = new ethers.Contract(tokenAddress, OFT_ABI, provider);
  
  const [name, symbol, decimals, totalSupply] = await Promise.all([
    contract.name().catch(() => "Unknown"),
    contract.symbol().catch(() => "Unknown"),
    contract.decimals(),
    contract.totalSupply(),
  ]);
  
  return {
    name,
    symbol,
    decimals,
    totalSupply: ethers.utils.formatUnits(totalSupply, decimals),
  };
}

/**
 * Get user's token balance
 */
export async function getUserTokenBalance(
  provider: ethers.providers.Web3Provider,
  tokenAddress: string,
  userAddress: string
): Promise<{
  balance: string;
  decimals: number;
  symbol: string;
}> {
  const contract = new ethers.Contract(tokenAddress, OFT_ABI, provider);
  
  const [balance, decimals, symbol] = await Promise.all([
    contract.balanceOf(userAddress),
    contract.decimals(),
    contract.symbol().catch(() => "Unknown"),
  ]);
  
  return {
    balance: ethers.utils.formatUnits(balance, decimals),
    decimals,
    symbol,
  };
}

/**
 * Estimate bridge costs before execution
 */
export async function estimateBridgeCosts(
  provider: ethers.providers.Web3Provider,
  tokenAddress: string,
  toSolanaAddress: string,
  amountUI: string
): Promise<{
  layerZeroFee: string;
  estimatedGasFee: string;
  totalEstimatedCost: string;
}> {
  const contract = new ethers.Contract(tokenAddress, OFT_ABI, provider);
  const decimals = await contract.decimals();
  const amountLD = ethers.utils.parseUnits(amountUI, decimals);
  const toBytes32 = solanaAddressToBytes32(toSolanaAddress);
  
  const sendParam = {
    dstEid: BRIDGE_CONFIG.EIDs.SOLANA,
    to: toBytes32,
    amountLD: amountLD,
    minAmountLD: amountLD,
    extraOptions: "0x",
    composeMsg: "0x",
    oftCmd: "0x"
  };
  
  const [feeQuote, gasPrice] = await Promise.all([
    contract.quoteSend(sendParam, false),
    provider.getGasPrice(),
  ]);
  
  // Estimate gas for bridge transaction
  const estimatedGas = ethers.BigNumber.from(200000); // Conservative estimate
  const estimatedGasFee = estimatedGas.mul(gasPrice);
  const totalCost = estimatedGasFee.add(feeQuote.nativeFee);
  
  return {
    layerZeroFee: ethers.utils.formatEther(feeQuote.nativeFee) + " ETH",
    estimatedGasFee: ethers.utils.formatEther(estimatedGasFee) + " ETH",
    totalEstimatedCost: ethers.utils.formatEther(totalCost) + " ETH",
  };
}