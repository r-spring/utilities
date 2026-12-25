-- Decompilator test fixture: compiled in CI with luac 5.1 to 5.4 and LuaJIT
-- (test/fixtures/bytecode/build.sh). Valid in every one of them.
local Account = {}
Account.__index = Account

function Account.new(owner, balance)
  local self = setmetatable({}, Account)
  self.owner = owner
  self.balance = balance or 0
  return self
end

function Account:deposit(amount)
  if amount <= 0 then
    error("deposit must be positive")
  end
  self.balance = self.balance + amount
  return self.balance
end

local function make_counter(step)
  local count = 0
  return function()
    count = count + step
    return count
  end
end

local function summarize(...)
  local total, n = 0, select("#", ...)
  for i, v in ipairs({ ... }) do
    total = total + v * i
  end
  local k = 1
  while k < n do
    k = k * 2
  end
  return total, k
end

local acct = Account.new("decompilator", 10)
acct:deposit(5)
local next_id = make_counter(3)
next_id()
print(acct.owner, acct.balance, next_id(), summarize(1, 2, 3))
return Account
