// A small .NET Framework program for the obfuscation tests (build.ps1 compiles it with
// the C# compiler that ships with Windows, then ConfuserEx renames it). C# 5 only.
using System;

namespace Decompilator.Fixture
{
    internal sealed class Account
    {
        private readonly string owner;
        private int balance;

        internal Account(string owner)
        {
            this.owner = owner;
        }

        internal int Balance
        {
            get { return balance; }
        }

        internal int Deposit(int amount)
        {
            if (amount <= 0)
            {
                throw new ArgumentException("deposit must be positive");
            }
            balance += amount;
            return balance;
        }

        internal int Withdraw(int amount)
        {
            if (amount > balance)
            {
                throw new InvalidOperationException("not enough money");
            }
            balance -= amount;
            return balance;
        }

        internal string Describe()
        {
            return owner + ": " + balance;
        }
    }

    internal static class Program
    {
        private static int Main()
        {
            Account account = new Account("decompilator");
            account.Deposit(42);
            account.Withdraw(2);
            Console.WriteLine(account.Describe());
            return account.Balance == 40 ? 0 : 1;
        }
    }
}
