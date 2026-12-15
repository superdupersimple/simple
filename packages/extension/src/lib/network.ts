/**
 * Extension network preference — mainnet (Base, default) vs testnet (Base Sepolia).
 * Fail-closed: anything other than explicit "testnet" is mainnet.
 */
import {
  resolveNetwork,
  servicesFor,
  type RadiusNetwork,
  type RadiusNetworkName,
  type Services,
} from "@simple/core";

export type ExtNetworkName = RadiusNetworkName;

export function normalizeExtNetwork(raw: unknown): ExtNetworkName {
  return resolveNetwork(typeof raw === "string" ? raw : undefined).name;
}

export async function getStoredNetwork(): Promise<ExtNetworkName> {
  const { network } = await chrome.storage.local.get("network");
  return normalizeExtNetwork(network);
}

export async function setStoredNetwork(name: ExtNetworkName): Promise<void> {
  await chrome.storage.local.set({ network: name === "testnet" ? "testnet" : "mainnet" });
}

export function networkProfile(name: ExtNetworkName): RadiusNetwork {
  return resolveNetwork(name);
}

export function servicesForNetwork(name: ExtNetworkName): Services {
  return servicesFor(networkProfile(name));
}
