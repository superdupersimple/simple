// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/**
 * MLDSAAccount — a post-quantum ERC-4337 smart account for Radius testnet.
 *
 * Binds the keccak256 of an ML-DSA-87 (FIPS-204) public key at deploy time.
 * `validateUserOp` reconstructs `publicKey || signature || userOpHash` and calls
 * the Radius ML-DSA-87 precompile at MLDSA_PRECOMPILE. It accepts the operation
 * iff:
 *   1. keccak256(publicKey) == pubKeyHash  (the key bound to this account), and
 *   2. the precompile returns a 32-byte value ending in 0x01 (valid signature).
 *
 * There is NO ECDSA owner. This is the only account model on Radius testnet.
 *
 * The UserOperation `signature` field carries `publicKey(2592) || sig(4627)`
 * (~7219 bytes). The precompile uses an empty context and never reverts.
 *
 * NOTE: this targets EntryPoint v0.7 (canonical 0x0000000071727De22E5E9d8BAf0edAc6f37da032).
 */

interface IEntryPoint {
    function getNonce(address sender, uint192 key) external view returns (uint256);
}

struct PackedUserOperation {
    address sender;
    uint256 nonce;
    bytes initCode;
    bytes callData;
    bytes32 accountGasLimits;
    uint256 preVerificationGas;
    bytes32 gasFees;
    bytes paymasterAndData;
    bytes signature;
}

contract MLDSAAccount {
    /// Radius ML-DSA-87 verification precompile (empty context).
    address public constant MLDSA_PRECOMPILE = 0xeC97cF6eE789a751B948eB92758a7cbA929E8F22;

    /// ML-DSA-87 key/signature sizes (bytes).
    uint256 internal constant PUBKEY_LEN = 2592;
    uint256 internal constant SIG_LEN = 4627;

    IEntryPoint public immutable entryPoint;

    /// keccak256 of the ML-DSA-87 public key bound to this account.
    bytes32 public pubKeyHash;

    bool private _initialized;

    uint256 private constant SIG_VALIDATION_FAILED = 1;
    uint256 private constant SIG_VALIDATION_SUCCESS = 0;

    error NotEntryPoint();
    error AlreadyInitialized();

    modifier onlyEntryPoint() {
        if (msg.sender != address(entryPoint)) revert NotEntryPoint();
        _;
    }

    constructor(IEntryPoint _entryPoint) {
        entryPoint = _entryPoint;
    }

    /// Bind the ML-DSA-87 public-key hash. Called once by the factory on deploy.
    function initialize(bytes32 _pubKeyHash) external {
        if (_initialized) revert AlreadyInitialized();
        _initialized = true;
        pubKeyHash = _pubKeyHash;
    }

    /**
     * ERC-4337 validation. Splits the signature into publicKey || sig, checks the
     * bound key, then asks the precompile to verify sig over userOpHash.
     */
    function validateUserOp(
        PackedUserOperation calldata userOp,
        bytes32 userOpHash,
        uint256 missingAccountFunds
    ) external onlyEntryPoint returns (uint256 validationData) {
        bytes calldata sigField = userOp.signature;
        if (sigField.length != PUBKEY_LEN + SIG_LEN) {
            return SIG_VALIDATION_FAILED;
        }

        bytes calldata publicKey = sigField[0:PUBKEY_LEN];
        bytes calldata signature = sigField[PUBKEY_LEN:PUBKEY_LEN + SIG_LEN];

        // 1. The presented key must be the one this account was bound to.
        if (keccak256(publicKey) != pubKeyHash) {
            return SIG_VALIDATION_FAILED;
        }

        // 2. Ask the Radius precompile: verify(publicKey, signature, userOpHash).
        //    Input = publicKey || signature || message(32). Output = 32 bytes.
        bytes memory input = abi.encodePacked(publicKey, signature, userOpHash);
        (bool ok, bytes memory out) = MLDSA_PRECOMPILE.staticcall(input);
        if (!ok || out.length != 32) {
            return SIG_VALIDATION_FAILED;
        }
        // Success iff the last byte is 0x01.
        if (uint8(out[31]) != 1) {
            return SIG_VALIDATION_FAILED;
        }

        // Pay the EntryPoint any missing prefund.
        if (missingAccountFunds > 0) {
            (bool paid, ) = payable(msg.sender).call{value: missingAccountFunds}("");
            (paid); // ignore result per ERC-4337
        }

        return SIG_VALIDATION_SUCCESS;
    }

    /// Execute a call from the account (EntryPoint-gated).
    function execute(address dest, uint256 value, bytes calldata func)
        external
        onlyEntryPoint
    {
        (bool success, bytes memory result) = dest.call{value: value}(func);
        if (!success) {
            assembly {
                revert(add(result, 32), mload(result))
            }
        }
    }

    /// Batch execute.
    function executeBatch(
        address[] calldata dest,
        uint256[] calldata value,
        bytes[] calldata func
    ) external onlyEntryPoint {
        require(dest.length == func.length, "len mismatch");
        for (uint256 i = 0; i < dest.length; i++) {
            uint256 v = value.length == dest.length ? value[i] : 0;
            (bool success, bytes memory result) = dest[i].call{value: v}(func[i]);
            if (!success) {
                assembly {
                    revert(add(result, 32), mload(result))
                }
            }
        }
    }

    receive() external payable {}
}
