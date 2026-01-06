'use client'

import { SolanaWalletProvider } from "./SolanaWalletProvider";
import { EthereumWalletProvider } from "./EthereumWalletProvider";
import { Web3Provider } from "./Web3Provider";

export function ClientProviders({ children }: { children: React.ReactNode }) {
  return (
    <Web3Provider>
      <EthereumWalletProvider>
        <SolanaWalletProvider>
          {children}
        </SolanaWalletProvider>
      </EthereumWalletProvider>
    </Web3Provider>
  );
}