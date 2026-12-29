# @emulators/stripe

Stripe API emulation with customers, payment methods, customer sessions, payment intents, charges, products, prices, and checkout sessions. Includes a hosted checkout page and webhook delivery.

Part of [emulate](https://github.com/vercel-labs/emulate) — local drop-in replacement services for CI and no-network sandboxes.

## Install

```bash
npm install @emulators/stripe
```

## Endpoints

### Customers
- `POST /v1/customers` — create customer
- `GET /v1/customers/:id` — retrieve customer
- `POST /v1/customers/:id` — update customer
- `DELETE /v1/customers/:id` — delete customer
- `GET /v1/customers` — list customers

### Payment Methods
- `GET /v1/payment_methods` — list payment methods

### Customer Sessions
- `POST /v1/customer_sessions` — create customer session

### Payment Intents
- `POST /v1/payment_intents` — create payment intent
- `GET /v1/payment_intents/:id` — retrieve payment intent
- `POST /v1/payment_intents/:id` — update payment intent
- `POST /v1/payment_intents/:id/confirm` — confirm payment intent
- `POST /v1/payment_intents/:id/cancel` — cancel payment intent
- `GET /v1/payment_intents` — list payment intents

### Charges
- `GET /v1/charges/:id` — retrieve charge
- `GET /v1/charges` — list charges

### Products
- `POST /v1/products` — create product
- `GET /v1/products/:id` — retrieve product
- `GET /v1/products` — list products

### Prices
- `POST /v1/prices` — create price
- `GET /v1/prices/:id` — retrieve price
- `GET /v1/prices` — list prices

### Subscriptions

- `POST /v1/subscriptions` — create a subscription on a recurring price; its first invoice is created and paid at once
- `GET /v1/subscriptions/:id` — retrieve subscription
- `POST /v1/subscriptions/:id` — update subscription (`cancel_at_period_end`, `default_payment_method`, `metadata`, a new `items[0][price]`; a new interval or `billing_cycle_anchor[type]=now` restarts the period and bills it, with a proration credit unless `proration_behavior=none`)
- `DELETE /v1/subscriptions/:id` — cancel subscription
- `GET /v1/subscriptions` — list subscriptions (filter by `customer`, `price`, `status`; canceled ones only with `status=canceled` or `status=all`)

### Invoices

- `GET /v1/invoices/:id` — retrieve invoice
- `GET /v1/invoices` — list invoices (filter by `customer`, `subscription`, `status`)
- `GET /v1/invoice_payments/:id` — retrieve invoice payment
- `GET /v1/invoice_payments` — list invoice payments (filter by `invoice`, `payment[payment_intent]`)

### Checkout Sessions
- `POST /v1/checkout/sessions` — create checkout session
- `GET /v1/checkout/sessions/:id` — retrieve session
- `POST /v1/checkout/sessions/:id/expire` — expire session
- `GET /v1/checkout/sessions` — list sessions (filter by `customer`, `status`, `payment_status`)
- `GET /checkout/:id` — hosted checkout page (HTML)
- `POST /checkout/:id/complete` — complete payment flow

## Webhooks

Events are delivered to configured webhook URLs:
- Webhooks configured with a secret include `Stripe-Signature: t=<timestamp>,v1=<signature>`, signed over `<timestamp>.<raw body>`
- `checkout.session.completed` — when a checkout session is completed
- `checkout.session.expired` — when a checkout session expires

## Seed Configuration

```yaml
stripe:
  customers:
    - name: Test Customer
      email: test@example.com
  products:
    - name: Pro Plan
  prices:
    - product: Pro Plan
      unit_amount: 2000
      currency: usd
      recurring:
        interval: month
```

## Links

- [Full documentation](https://emulate.dev)
- [GitHub](https://github.com/vercel-labs/emulate)
