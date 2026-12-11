// SPDX-License-Identifier: MIT
// Decompilator test fixture: compiled in CI with solc (test/fixtures/bytecode/build.sh).
pragma solidity >=0.8.20;

contract Vault {
    event Deposited(address indexed from, uint256 amount);
    event Transfer(address indexed from, address indexed to, uint256 value);

    error Insufficient(uint256 have, uint256 want);

    string public name;
    address public owner;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;

    constructor(string memory name_) {
        name = name_;
        owner = msg.sender;
    }

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
        totalSupply += msg.value;
        emit Deposited(msg.sender, msg.value);
    }

    function transfer(address to, uint256 value) external returns (bool) {
        uint256 have = balanceOf[msg.sender];
        if (have < value) revert Insufficient(have, value);
        balanceOf[msg.sender] = have - value;
        balanceOf[to] += value;
        emit Transfer(msg.sender, to, value);
        return true;
    }

    function sweep(address payable to) external {
        require(msg.sender == owner, "only the owner may sweep");
        (bool ok, ) = to.call{value: address(this).balance}("");
        require(ok, "sweep failed");
    }
}
