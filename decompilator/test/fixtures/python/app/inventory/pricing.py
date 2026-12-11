"""Prices for the fixture."""


class PriceBook:
    def __init__(self, discount=0.0):
        self.discount = discount
        self.prices = {}

    def add_price(self, name, price):
        self.prices[name] = price

    def discounted_price(self, name):
        price = self.prices.get(name, 0.0)
        return round(price * (1.0 - self.discount), 2)
