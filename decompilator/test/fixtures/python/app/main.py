"""The Python fixture: a small program with a class, functions and a package.

Its names are checked after decompiling: ShoppingCart, add_item, total_quantity,
checkout_banner, main; Inventory, restock_all, low_stock; PriceBook, add_price,
discounted_price.
"""

import sys

from inventory import Inventory, restock_all
from inventory.pricing import PriceBook


class ShoppingCart:
    """Items someone is about to buy."""

    def __init__(self, owner):
        self.owner = owner
        self.items = []

    def add_item(self, name, quantity=1):
        self.items.append((name, quantity))
        return len(self.items)

    def total_quantity(self):
        total = 0
        for _name, quantity in self.items:
            total += quantity
        return total


def checkout_banner(cart, prices):
    cost = sum(prices.discounted_price(name) * quantity for name, quantity in cart.items)
    return "Checkout for %s: %d items, %.2f" % (cart.owner, cart.total_quantity(), cost)


def main(argv):
    stock = Inventory({"apple": 2, "pear": 0})
    restock_all(stock, 5)
    prices = PriceBook(discount=0.1)
    prices.add_price("apple", 1.25)
    prices.add_price("pear", 2.0)
    cart = ShoppingCart("fixture-user")
    cart.add_item("apple", 3)
    cart.add_item("pear")
    print(checkout_banner(cart, prices))
    if len(argv) > 1 and argv[1] == "--low":
        print(", ".join(stock.low_stock(3)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
