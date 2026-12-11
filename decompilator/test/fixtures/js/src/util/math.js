// Total price of a shopping basket. The JavaScript integration tests look for this
// file, with this exact text, in what source maps give back.
export function computeTotal(items) {
  let total = 0;
  for (const item of items) {
    total += item.price * item.quantity;
  }
  return total;
}