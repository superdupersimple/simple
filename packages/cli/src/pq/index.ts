/**
 * Vendored Radius post-quantum (ML-DSA-87) client for the published CLI.
 * Source of truth remains packages/core — keep in sync when PQ APIs change.
 * @simple/core is private (workspace-only); npm consumers need these files.
 */
export {
  createPqWallet,
  walletFromPqKeys,
  pqSeedFromMnemonic,
  getPqBalance,
  isPqDeployed,
  fundPqAccount,
  fundPqNative,
  sendPqSbc,
  resolveTestnetSubmitterKey,
  TESTNET_DOGFOOD_KEY,
  TESTNET_DOGFOOD_EOA,
  TESTNET_ANVIL_KEYS,
  type PqWallet,
  type PqSendResult,
} from "./pq-client.js";

export {
  RADIUS_TESTNET,
  RADIUS_MAINNET,
  resolveNetwork,
  mldsaFactoryFor,
  isPostQuantum,
  type RadiusNetworkName,
  type RadiusNetwork,
} from "./networks.js";

export {
  PQ_GAS_CEILINGS,
  createSignedRelayRpc,
  pqSendSponsored,
  pqSendUserOp,
  type PqCall,
  type PqSigner,
  type PqSponsoredResult,
} from "./pq-send.js";

export {
  deriveRadiusWallet,
  deriveAuthKey,
  type AccountModel,
  type RadiusWallet,
  type PqIdentity,
  type AuthIdentity,
} from "./radius-wallet.js";
