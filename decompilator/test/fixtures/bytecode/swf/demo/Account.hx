package demo;

class Account {
	public var owner(default, null):String;

	var balance:Int = 0;

	public function new(owner:String) {
		this.owner = owner;
	}

	public function deposit(amount:Int):Int {
		if (amount <= 0)
			throw "deposit must be positive";
		balance += amount;
		return balance;
	}

	public function describe():String {
		return owner + ": " + balance;
	}
}
