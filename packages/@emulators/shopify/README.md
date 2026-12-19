# @emulators/shopify

Stateful Shopify Storefront GraphQL API emulator for [emulate](https://emulate.dev).

## Usage

```bash
npx emulate --service shopify
npx emulate --service shopify --portless
```

```typescript
import { createEmulator } from "emulate";

const shopify = await createEmulator({ service: "shopify", port: 0 });
const res = await fetch(`${shopify.url}/api/2026-10/graphql.json`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-Shopify-Storefront-Access-Token": "shptka_emulate_public",
  },
  body: JSON.stringify({ query: "{ shop { name } products(first: 5) { nodes { handle title } } }" }),
});
await shopify.close();
```

See the [Shopify Storefront API docs](https://emulate.dev/docs/shopify) for full details.
