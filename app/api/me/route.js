import { core } from '@/src/server/load';
import { json, route, authUser } from '@/src/server/http';


const stripeReady = Boolean(
  process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET && process.env.STRIPE_PRICE_ID,
);

export const GET = route(async (request) => {
  const user = authUser(request);
  return json({
    email: user.email,
    ...core.allowance(user),
    menus: core.engine.workflows,
    formats: core.engine.defaultFormats,
    vision: core.engine.visionReady(),
    pdf: true,
    billing: stripeReady,
    customer: Boolean(user.customer),
  });
});
