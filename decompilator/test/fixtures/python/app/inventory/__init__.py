"""Stock levels for the fixture."""


class Inventory:
    def __init__(self, levels):
        self.levels = dict(levels)

    def low_stock(self, threshold):
        return sorted(name for name, count in self.levels.items() if count < threshold)


def restock_all(inventory, amount):
    for name in inventory.levels:
        inventory.levels[name] += amount
    return inventory
