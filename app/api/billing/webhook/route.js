import { core } from '@/src/server/load';
import { json } from '@/src/server/http';


/**
 * Webhook Stripe. Tanda tangan dihitung dari body mentah, jadi handler ini
 * membaca `request.text()` sebelum apa pun menyentuh body tersebut.
 */
export async function POST(request) {
  if (!core.stripe) return json({ error: 'Pembayaran belum dikonfigurasi.' }, 503);

  const payload = await request.text();
  const signature = request.headers.get('stripe-signature');
  let event;
  try {
    event = core.stripe.webhooks.constructEvent(payload, signature, process.env.STRIPE_WEBHOOK_SECRET);
  } catch {
    return json({ error: 'Tanda tangan tidak valid.' }, 400);
  }

  if (event.type.startsWith('customer.subscription.')) {
    const customer = event.data.object.customer;
    const subscriptions = await core.stripe.subscriptions.list({ customer, status: 'all', limit: 100 });
    const active = subscriptions.data.find(
      (subscription) =>
        ['active', 'trialing'].includes(subscription.status) &&
        subscription.items.data.some((item) => item.price.id === process.env.STRIPE_PRICE_ID),
    );
    core.run('UPDATE users SET sub = ? WHERE customer = ?', active?.status || 'inactive', customer);
  }

  return json({ received: true });
}
