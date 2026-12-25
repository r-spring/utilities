import { format } from './money';

export interface Item {
  name: string;
  cents: number;
  count: number;
}

export class Cart {
  private readonly items = new Map<string, Item>();

  add(item: Item): void {
    const known = this.items.get(item.name);
    this.items.set(item.name, known ? { ...known, count: known.count + item.count } : item);
  }

  get total(): string {
    let cents = 0;
    for (const item of this.items.values()) cents += item.cents * item.count;
    return format(cents);
  }
}
