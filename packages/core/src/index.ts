export { radius, CHAINS, HOME_CHAIN, RECEIVE_ASSETS, type ChainKey } from "./chains";

export {
  RADIUS_MAINNET,
  RADIUS_TESTNET,
  NETWORKS,
  normalizeNetworkName,
  resolveNetwork,
  activeNetwork,
  servicesFor,
  swapApiFor,
  baseSettleFor,
  isRealMoney,
  isPostQuantum,
  mldsaFactoryFor,
  networkLabel,
  networkBadge,
  explorerAddressLink,
  explorerTxLink,
  type RadiusNetwork,
  type RadiusNetworkName,
  type Services,
  type BaseSettleProfile,
  type BasePermitToken,
} from "./networks";

// Post-quantum (ML-DSA-87) — Radius testnet only
export {
  MLDSA87,
  generateMlDsa87Keypair,
  mlDsa87Sign,
  mlDsa87Verify,
  mlDsaPublicKeyHash,
  encodeMlDsaPrecompileInput,
  encodeUserOpSignature,
  decodeUserOpSignature,
  signUserOpHash,
  mldsaHexUtils,
  type MlDsaKeypair,
} from "./mldsa";

export {
  mldsaFactoryAbi,
  encodeCreateAccountCalldata,
  buildMldsaInitCode,
  getMldsaAccountAddress,
  mldsaAccountCommitment,
} from "./mldsa-account";
export {
  MLDSA_SETS,
  ERC1271_MAGIC,
  mldsaV2FactoryAbi,
  mldsaV2AccountAbi,
  generateMlDsaKeypair,
  encodeV2CreateAccountCalldata,
  encodeInitMLDSACalldata,
  signV2UserOpHash,
  erc1271Message,
  signV2Erc1271,
  verifyV2Erc1271,
  createPqTypedDataSigner,
  type MlDsaSet,
} from "./mldsa-v2";

export {
  PQ_GAS_CEILINGS,
  createSignedRelayRpc,
  pqSendSponsored,
  pqSendUserOp,
  type PqCall,
  type PqSigner,
  type PqSponsoredResult,
} from "./pq-send";

export {
  deriveRadiusWallet,
  type AccountModel,
  type RadiusWallet,
  type PqIdentity,
  type AuthIdentity,
} from "./radius-wallet";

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
} from "./pq-client";

export {
  createMnemonic,
  isValidMnemonic,
  deriveKeys,
  zeroKeys,
  encryptVault,
  decryptVault,
  decryptVaultWithKey,
  type VaultCiphertext,
  type DerivedKeys,
} from "./vault";

export {
  checkPassword,
  isLegacyPasswordLength,
  PASSWORD_MIN_LENGTH,
  type PasswordCheck,
} from "./password";

export {
  canAttempt,
  recordFailure,
  recordSuccess,
  backoffMs,
  EMPTY_LOCKOUT,
  MAX_UNLOCK_FAILURES,
  type LockoutState,
  type LockoutDecision,
} from "./lockout";

export {
  setSignedFetchConfig,
  buildSignedFetchConfig,
  createSignedFetch,
  type SignedFetchConfig,
} from "./signed-fetch";

export {
  deriveAddresses,
  getRadiusAccount,
  type WalletAddresses,
} from "./accounts";

export {
  getSbcBalance,
  getBaseStableBalance,
  getSettledBalance,
  formatUsd,
  getDisplayBalance,
} from "./balance";

export {
  sendSbc,
  sendUserOp,
  type SendResult,
  type DappCall,
} from "./send";

export {
  getActivity,
  setActivityProxyUrl,
  truncateAddress,
  sanitizeDetailUrl,
  formatActivityAmount,
  type ActivityItem,
} from "./history";

export {
  getUnsettledBalance,
  settleToRadius,
  consolidateEoaToSimpleAccount,
  checkSettleStatus,
  type SettleResult,
  type SettleStatus,
} from "./settle";

export {
  getKernelBalance,
  sweepKernelToEoa,
  type SweepResult,
} from "./sweep";

export {
  SIMPLE_DIRECTORY_URL,
  resolveDirectoryAddress,
  isDirectoryAddress,
  DirectoryError,
  type DirectoryResult,
} from "./directory";

