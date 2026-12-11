// Fixture for the native tests: a Rust program with a named function, a struct with
// a method and a trait implementation.
use std::env;

struct Counter {
    total: u32,
}

trait Describe {
    fn describe(&self) -> String;
}

impl Counter {
    #[inline(never)]
    fn add_text(&mut self, text: &str) {
        self.total = compute_checksum(text).wrapping_add(self.total);
    }
}

impl Describe for Counter {
    #[inline(never)]
    fn describe(&self) -> String {
        format!("counter at {}", self.total)
    }
}

#[inline(never)]
fn compute_checksum(text: &str) -> u32 {
    text.bytes().fold(0u32, |sum, b| (sum.wrapping_mul(31) + b as u32) % 65521)
}

fn main() {
    let input = env::args().nth(1).unwrap_or_else(|| "decompilator".to_string());
    let mut counter = Counter { total: 0 };
    counter.add_text(&input);
    println!("checksum({}) = {}", input, compute_checksum(&input));
    println!("{}", counter.describe());
}
