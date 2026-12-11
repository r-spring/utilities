import { computeTotal } from './util/math.js';
import { GREETING, shout } from './util/strings.js';
import legacy from './cjs/legacy.cjs';
import config from './cjs/config.cjs';

export async function describeBasket(items) {
  const total = computeTotal(items);
  const lazy = await import('./lazy.js');
  return `${shout(GREETING)} ${total} ${legacy.legacyLabel} ${config.endpoint} ${lazy.lazyMessage}`;
}

globalThis.fixtureResult = describeBasket([{ price: 2, quantity: 3 }]);