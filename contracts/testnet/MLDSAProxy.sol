// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * MLDSAProxy — minimal ERC-1967 proxy for MLDSAAccountV2.
 * The constructor stores the implementation and delegatecalls `data` (initMLDSA) in the same transaction,
 * so a freshly created account can never be initialized by anyone else.
 */
contract MLDSAProxy {
    bytes32 internal constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    constructor(address implementation, bytes memory data) payable {
        require(implementation.code.length > 0, "no implementation");
        assembly {
            sstore(IMPLEMENTATION_SLOT, implementation)
        }
        (bool ok, bytes memory ret) = implementation.delegatecall(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    fallback() external payable {
        _delegate();
    }

    receive() external payable {
        _delegate();
    }

    function _delegate() internal {
        assembly {
            let impl := sload(IMPLEMENTATION_SLOT)
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}
