// The same program without CommonJS modules, for Rollup (which needs a plugin for them).
import { computeTotal } from './util/math.js';
import { GREETING, shout } from './util/strings.js';

export async function describeBasket(items) {
  const total = computeTotal(items);
  const lazy = await import('./lazy.js');
  return `${shout(GREETING)} ${total} ${lazy.lazyMessage}`;
}

globalThis.fixtureResult = describeBasket([{ price: 2, quantity: 3 }]);