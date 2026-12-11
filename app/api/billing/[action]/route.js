import { core } from '@/src/server/load';
import { json, route, authUser } from '@/src/server/http';


/** Portal langganan dan sesi checkout Stripe. */
export const POST = route(async (request, { params }) => {
  const user = authUser(request);
  const { action } = await params;
  if (!core.stripe) throw core.fail('Pembayaran belum dikonfigurasi.', 503);

  let customer = user.customer;
  if (!customer) {
    const created = await core.stripe.customers.create(
      { email: user.email },
      { idempotencyKey: 'lembar-user-' + user.id },
    );
    customer = created.id;
    core.run('UPDATE users SET customer = ? WHERE id = ?', customer, user.id);
  }

  if (action === 'portal') {
    const session = await core.stripe.billingPortal.sessions.create({ customer, return_url: core.origin });
    return json({ url: session.url });
  }

  if (action !== 'checkout' || core.allowance(user).plan === 'Pro') throw core.fail('Checkout tidak tersedia.');
  const session = await core.stripe.checkout.sessions.create({
    mode: 'subscription',
    customer,
    line_items: [{ price: process.env.STRIPE_PRICE_ID, quantity: 1 }],
    success_url: core.origin + '/?billing=success',
    cancel_url: core.origin,
  });
  return json({ url: session.url });
});
