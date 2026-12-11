// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MLDSAAccountV2} from "./MLDSAAccountV2.sol";
import {MLDSAProxy} from "./MLDSAProxy.sol";

/**
 * MLDSAAccountV2Factory — deterministic (CREATE2) upgradeable PQ accounts.
 * Each account is an MLDSAProxy → `implementation`, initialized with its ML-DSA public key in the same
 * transaction. The address is a pure function of (factory, implementation, publicKey, salt), so it can be
 * funded before deployment and deployed through the first UserOp's initCode — same flow as v1.
 * One factory per implementation (i.e. per EntryPoint + parameter set).
 */
contract MLDSAAccountV2Factory {
    MLDSAAccountV2 public immutable implementation;

    event AccountCreated(address indexed account, bytes32 indexed pubKeyHash, uint256 salt);

    constructor(MLDSAAccountV2 implementation_) {
        implementation = implementation_;
    }

    function createAccount(bytes calldata publicKey, uint256 salt) external returns (address account) {
        address predicted = getAddress(publicKey, salt);
        if (predicted.code.length > 0) return predicted;
        account = address(new MLDSAProxy{salt: _salt(publicKey, salt)}(address(implementation), _init(publicKey)));
        emit AccountCreated(account, keccak256(publicKey), salt);
    }

    function getAddress(bytes calldata publicKey, uint256 salt) public view returns (address) {
        bytes32 codeHash = keccak256(
            abi.encodePacked(type(MLDSAProxy).creationCode, abi.encode(address(implementation), _init(publicKey)))
        );
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(publicKey, salt), codeHash)))));
    }

    function _init(bytes calldata publicKey) internal pure returns (bytes memory) {
        return abi.encodeCall(MLDSAAccountV2.initMLDSA, (publicKey));
    }

    function _salt(bytes calldata publicKey, uint256 salt) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(keccak256(publicKey), salt));
    }
}
