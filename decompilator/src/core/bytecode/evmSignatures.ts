import { keccakHex } from './keccak.js';

/**
 * A small, bundled list of well-known Solidity signatures, so the EVM listing can name
 * common functions, errors and events without asking an online database. Their
 * selectors (first 4 bytes of keccak256) and topics are computed here, not copied.
 */

const FUNCTIONS = [
  // ERC-20 and extensions
  'totalSupply()', 'balanceOf(address)', 'transfer(address,uint256)', 'transferFrom(address,address,uint256)',
  'approve(address,uint256)', 'allowance(address,address)', 'name()', 'symbol()', 'decimals()',
  'increaseAllowance(address,uint256)', 'decreaseAllowance(address,uint256)', 'mint(address,uint256)', 'burn(uint256)',
  'burnFrom(address,uint256)', 'burn(address,uint256)', 'cap()',
  'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)', 'nonces(address)', 'DOMAIN_SEPARATOR()', 'eip712Domain()',
  // ERC-721
  'ownerOf(uint256)', 'safeTransferFrom(address,address,uint256)', 'safeTransferFrom(address,address,uint256,bytes)',
  'setApprovalForAll(address,bool)', 'getApproved(uint256)', 'isApprovedForAll(address,address)', 'tokenURI(uint256)',
  'baseURI()', 'tokenOfOwnerByIndex(address,uint256)', 'tokenByIndex(uint256)', 'safeMint(address,uint256)',
  'onERC721Received(address,address,uint256,bytes)',
  // ERC-1155
  'balanceOfBatch(address[],uint256[])', 'safeTransferFrom(address,address,uint256,uint256,bytes)',
  'safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)', 'uri(uint256)',
  'onERC1155Received(address,address,uint256,uint256,bytes)', 'onERC1155BatchReceived(address,address,uint256[],uint256[],bytes)',
  // ERC-165, ownership, roles, pausing
  'supportsInterface(bytes4)', 'owner()', 'transferOwnership(address)', 'renounceOwnership()', 'pendingOwner()',
  'acceptOwnership()', 'hasRole(bytes32,address)', 'getRoleAdmin(bytes32)', 'grantRole(bytes32,address)',
  'revokeRole(bytes32,address)', 'renounceRole(bytes32,address)', 'DEFAULT_ADMIN_ROLE()', 'MINTER_ROLE()', 'PAUSER_ROLE()',
  'paused()', 'pause()', 'unpause()',
  // Proxies and initialisers
  'implementation()', 'admin()', 'upgradeTo(address)', 'upgradeToAndCall(address,bytes)', 'changeAdmin(address)',
  'proxiableUUID()', 'UPGRADE_INTERFACE_VERSION()', 'initialize()', 'initialize(address)', 'version()',
  // ERC-4626 vaults
  'asset()', 'totalAssets()', 'convertToShares(uint256)', 'convertToAssets(uint256)', 'maxDeposit(address)',
  'previewDeposit(uint256)', 'deposit(uint256,address)', 'maxMint(address)', 'previewMint(uint256)', 'mint(uint256,address)',
  'maxWithdraw(address)', 'previewWithdraw(uint256)', 'withdraw(uint256,address,address)', 'maxRedeem(address)',
  'previewRedeem(uint256)', 'redeem(uint256,address,address)',
  // WETH, Multicall, Safe
  'deposit()', 'withdraw(uint256)', 'withdraw()', 'multicall(bytes[])', 'aggregate((address,bytes)[])',
  'tryAggregate(bool,(address,bytes)[])', 'aggregate3((address,bool,bytes)[])',
  'execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)', 'getOwners()',
  'getThreshold()', 'nonce()', 'execute(address,uint256,bytes)',
  // Uniswap V2 pair and router
  'getReserves()', 'token0()', 'token1()', 'factory()', 'swap(uint256,uint256,address,bytes)', 'sync()', 'skim(address)',
  'price0CumulativeLast()', 'price1CumulativeLast()', 'kLast()', 'WETH()', 'getAmountsOut(uint256,address[])',
  'swapExactTokensForTokens(uint256,uint256,address[],address,uint256)',
  'swapTokensForExactTokens(uint256,uint256,address[],address,uint256)',
  'swapExactETHForTokens(uint256,address[],address,uint256)', 'swapExactTokensForETH(uint256,uint256,address[],address,uint256)',
  'addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256)',
  'removeLiquidity(address,address,uint256,uint256,uint256,address,uint256)',
];

const ERRORS = [
  'Error(string)', 'Panic(uint256)',
  'OwnableUnauthorizedAccount(address)', 'OwnableInvalidOwner(address)',
  'ERC20InsufficientBalance(address,uint256,uint256)', 'ERC20InvalidSender(address)', 'ERC20InvalidReceiver(address)',
  'ERC20InsufficientAllowance(address,uint256,uint256)', 'ERC20InvalidApprover(address)', 'ERC20InvalidSpender(address)',
  'ERC721InvalidOwner(address)', 'ERC721NonexistentToken(uint256)', 'ERC721IncorrectOwner(address,uint256,address)',
  'ERC721InsufficientApproval(address,uint256)', 'ERC721InvalidReceiver(address)',
  'AccessControlUnauthorizedAccount(address,bytes32)', 'ReentrancyGuardReentrantCall()', 'EnforcedPause()', 'ExpectedPause()',
  'InvalidInitialization()', 'NotInitializing()', 'SafeERC20FailedOperation(address)', 'AddressEmptyCode(address)',
  'FailedCall()',
];

const EVENTS = [
  'Transfer(address,address,uint256)', 'Approval(address,address,uint256)', 'ApprovalForAll(address,address,bool)',
  'OwnershipTransferred(address,address)', 'OwnershipTransferStarted(address,address)',
  'TransferSingle(address,address,address,uint256,uint256)', 'TransferBatch(address,address,address,uint256[],uint256[])',
  'URI(string,uint256)', 'Upgraded(address)', 'AdminChanged(address,address)', 'BeaconUpgraded(address)',
  'Paused(address)', 'Unpaused(address)', 'RoleGranted(bytes32,address,address)', 'RoleRevoked(bytes32,address,address)',
  'RoleAdminChanged(bytes32,bytes32,bytes32)', 'Initialized(uint8)', 'Initialized(uint64)',
  'Deposit(address,uint256)', 'Withdrawal(address,uint256)', 'Deposit(address,address,uint256,uint256)',
  'Withdraw(address,address,address,uint256,uint256)', 'Swap(address,uint256,uint256,uint256,uint256,address)',
  'Sync(uint112,uint112)', 'Mint(address,uint256,uint256)', 'Burn(address,uint256,uint256,address)',
];

let selectorIndex: Map<string, string[]> | undefined;
let topicIndex: Map<string, string> | undefined;

/** Known functions and errors by selector ("a9059cbb"). */
export function knownSelectors(): Map<string, string[]> {
  if (!selectorIndex) {
    selectorIndex = new Map();
    for (const sig of [...FUNCTIONS, ...ERRORS]) {
      const sel = keccakHex(sig).slice(0, 8);
      const list = selectorIndex.get(sel) ?? [];
      if (!list.includes(sig)) list.push(sig);
      selectorIndex.set(sel, list);
    }
  }
  return selectorIndex;
}

/** Known events by topic 0 (64 hex digits). */
export function knownTopics(): Map<string, string> {
  if (!topicIndex) {
    topicIndex = new Map();
    for (const sig of EVENTS) topicIndex.set(keccakHex(sig), sig);
  }
  return topicIndex;
}

export function selectorName(selector: string): string | undefined {
  return knownSelectors().get(selector.toLowerCase())?.join(' or ');
}
