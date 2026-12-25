"""Tells when the tide turns."""
from datetime import timedelta

HALF_TIDE = timedelta(hours=6, minutes=12)


class TideClock:
    def __init__(self, last_high):
        self.last_high = last_high

    def next_high(self, now):
        high = self.last_high
        while high <= now:
            high += 2 * HALF_TIDE
        return high

    def next_low(self, now):
        low = self.next_high(now) - HALF_TIDE
        return low if low > now else low + 2 * HALF_TIDE
