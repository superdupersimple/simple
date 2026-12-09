// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {MLDSAAccount, IEntryPoint} from "./MLDSAAccount.sol";

/**
 * MLDSAAccountFactory — deploys deterministic post-quantum accounts on Radius
 * testnet via CREATE2. The account address is a pure function of
 * (factory, salt, keccak256(publicKey), entryPoint), so it can be computed
 * counterfactually and funded before deployment.
 *
 * `getAddress()` is the authoritative source of an account's address — clients
 * must query it on-chain rather than predicting CREATE2 locally.
 */
contract MLDSAAccountFactory {
    IEntryPoint public immutable entryPoint;

    event AccountCreated(address indexed account, bytes32 indexed pubKeyHash, uint256 salt);

    constructor(IEntryPoint _entryPoint) {
        entryPoint = _entryPoint;
    }

    /// Deploy (or return existing) account for an ML-DSA-87 public key.
    function createAccount(bytes calldata publicKey, uint256 salt)
        external
        returns (MLDSAAccount account)
    {
        bytes32 pubKeyHash = keccak256(publicKey);
        address predicted = _getAddress(pubKeyHash, salt);
        if (predicted.code.length > 0) {
            return MLDSAAccount(payable(predicted));
        }
        account = new MLDSAAccount{salt: _salt(pubKeyHash, salt)}(entryPoint);
        account.initialize(pubKeyHash);
        emit AccountCreated(address(account), pubKeyHash, salt);
    }

    /// Counterfactual address for a public key + salt. Authoritative.
    function getAddress(bytes calldata publicKey, uint256 salt)
        external
        view
        returns (address)
    {
        return _getAddress(keccak256(publicKey), salt);
    }

    function _salt(bytes32 pubKeyHash, uint256 salt) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(pubKeyHash, salt));
    }

    function _getAddress(bytes32 pubKeyHash, uint256 salt) internal view returns (address) {
        bytes memory bytecode = abi.encodePacked(
            type(MLDSAAccount).creationCode,
            abi.encode(entryPoint)
        );
        bytes32 hash = keccak256(
            abi.encodePacked(bytes1(0xff), address(this), _salt(pubKeyHash, salt), keccak256(bytecode))
        );
        return address(uint160(uint256(hash)));
    }
}
