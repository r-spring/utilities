import { Cart } from './cart';

const cart = new Cart();
cart.add({ name: 'tomato seeds', cents: 349, count: 2 });
cart.add({ name: 'watering can', cents: 1890, count: 1 });
document.querySelector('#total')!.textContent = cart.total;
