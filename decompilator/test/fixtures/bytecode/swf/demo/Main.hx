package demo;

class Main extends flash.display.Sprite {
	public function new() {
		super();
		var account = new Account("decompilator");
		account.deposit(42);
		trace(account.describe());
		var payload = new Payload();
		trace("payload bytes: " + payload.length);
	}

	static function main() {
		flash.Lib.current.addChild(new Main());
	}
}
