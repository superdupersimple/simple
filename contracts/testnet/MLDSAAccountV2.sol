// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * MLDSAAccountV2 — post-quantum ERC-4337 (EntryPoint v0.7) account for Radius.
 *
 * What changes vs MLDSAAccount (v1), each measured on Radius testnet (docs/radius-mldsa87-findings.md F10–F13):
 *  - Any ML-DSA parameter set: precompile address + key/signature sizes are immutables (44 / 65 / 87).
 *  - Public key stored ONCE as contract code (SSTORE2) → the UserOp signature is just the ML-DSA signature.
 *    Radius tx cost tracks calldata bytes (EIP-7623 floor), so this is the main gas lever (−11…−24% per send).
 *  - Prefund is paid even on a bad signature, so EntryPoint reports AA24 (v1 reports AA21 for bad signatures).
 *  - ERC-1271 isValidSignature: the SA can sign EIP-3009 transferWithAuthorization itself (x402 without an
 *    ECDSA courier). The ML-DSA message is hash ‖ account ‖ chainId, so a signature can't be replayed by
 *    another SA sharing the key or on another chain.
 *  - UUPS: deployed behind MLDSAProxy by MLDSAAccountV2Factory, so accounts can be upgraded later (authorized
 *    only by an ML-DSA-signed UserOp). An existing UUPS ECDSA SimpleAccount can also upgradeToAndCall into this
 *    implementation + initMLDSA in one UserOp: same address, same funds, ECDSA owner locked out (F13).
 *  - Storage lives in an ERC-7201 namespace, so it never collides with a previous implementation's slots.
 *
 * UNAUDITED. Proven on testnet only.
 */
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

contract MLDSAAccountV2 {
    bytes32 internal constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    // keccak256(abi.encode(uint256(keccak256("simple.mldsa.account.v2")) - 1)) & ~bytes32(uint256(0xff))  (ERC-7201)
    bytes32 internal constant KEY_SLOT = 0x2b9694a9c60b5a37a2480ddc72625ad59b72f838204de42884c53e0390a9e600;
    bytes4 internal constant ERC1271_MAGIC = 0x1626ba7e;

    address public immutable entryPoint;
    address public immutable precompile;
    uint256 public immutable pkLen;
    uint256 public immutable sigLen;
    address private immutable self;

    event MLDSAKeySet(address pointer);
    event Upgraded(address indexed implementation);

    constructor(address entryPoint_, address precompile_, uint256 pkLen_, uint256 sigLen_, bytes memory publicKey) {
        entryPoint = entryPoint_;
        precompile = precompile_;
        pkLen = pkLen_;
        sigLen = sigLen_;
        self = address(this);
        if (publicKey.length > 0) _setKey(publicKey); // direct deployment: key fixed at birth
    }

    receive() external payable {}

    modifier onlyEntryPoint() {
        require(msg.sender == entryPoint, "not entrypoint");
        _;
    }

    // ---------- key management ----------
    /// Called by a proxy in the same transaction as upgradeToAndCall (never on the implementation itself).
    function initMLDSA(bytes calldata publicKey) external {
        require(address(this) != self, "only via proxy");
        require(keyPointer() == address(0), "already initialized");
        _setKey(publicKey);
    }

    function keyPointer() public view returns (address p) {
        bytes32 s = KEY_SLOT;
        assembly {
            p := sload(s)
        }
    }

    function _setKey(bytes memory pk) internal {
        require(pk.length == pkLen, "bad key length");
        bytes memory init = abi.encodePacked(hex"61", uint16(pk.length + 1), hex"80600a3d393df3", hex"00", pk);
        address p;
        assembly {
            p := create(0, add(init, 32), mload(init))
        }
        require(p != address(0), "key store failed");
        bytes32 s = KEY_SLOT;
        assembly {
            sstore(s, p)
        }
        emit MLDSAKeySet(p);
    }

    function _verify(bytes calldata sig, bytes memory message) internal view returns (bool) {
        if (sig.length != sigLen) return false;
        address p = keyPointer();
        if (p == address(0)) return false;
        bytes memory pk;
        assembly {
            let size := sub(extcodesize(p), 1)
            pk := mload(0x40)
            mstore(pk, size)
            extcodecopy(p, add(pk, 32), 1, size)
            mstore(0x40, add(add(pk, 32), size))
        }
        (bool ok, bytes memory ret) = precompile.staticcall(abi.encodePacked(pk, sig, message));
        return ok && ret.length == 32 && uint8(ret[31]) == 1;
    }

    // ---------- ERC-4337 ----------
    function validateUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash, uint256 missingAccountFunds)
        external
        onlyEntryPoint
        returns (uint256 validationData)
    {
        validationData = _verify(userOp.signature, abi.encodePacked(userOpHash)) ? 0 : 1;
        if (missingAccountFunds > 0) {
            (bool ok,) = payable(msg.sender).call{value: missingAccountFunds}("");
            (ok);
        }
    }

    function execute(address dest, uint256 value, bytes calldata data) external onlyEntryPoint {
        (bool ok, bytes memory ret) = dest.call{value: value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    function executeBatch(address[] calldata dest, uint256[] calldata value, bytes[] calldata func) external onlyEntryPoint {
        require(dest.length == func.length && (value.length == 0 || value.length == dest.length), "length mismatch");
        for (uint256 i = 0; i < dest.length; i++) {
            (bool ok, bytes memory ret) = dest[i].call{value: value.length == 0 ? 0 : value[i]}(func[i]);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }

    // ---------- ERC-1271 ----------
    /// The ML-DSA signature must cover hash || this account || chainId, so one signature can't be reused by
    /// another account that shares the key, or on another chain.
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        return _verify(signature, abi.encodePacked(hash, address(this), block.chainid)) ? ERC1271_MAGIC : bytes4(0xffffffff);
    }

    // ---------- UUPS ----------
    function proxiableUUID() external view returns (bytes32) {
        require(address(this) == self, "must not be called through a proxy");
        return IMPLEMENTATION_SLOT;
    }

    /// Future upgrades: only the account itself (i.e. an ML-DSA-authorized UserOp calling execute(self, ...)).
    function upgradeToAndCall(address newImplementation, bytes calldata data) external payable {
        require(address(this) != self && msg.sender == address(this), "only self via proxy");
        require(newImplementation.code.length > 0, "no code");
        bytes32 s = IMPLEMENTATION_SLOT;
        assembly {
            sstore(s, newImplementation)
        }
        emit Upgraded(newImplementation);
        if (data.length > 0) {
            (bool ok, bytes memory ret) = newImplementation.delegatecall(data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }
}
