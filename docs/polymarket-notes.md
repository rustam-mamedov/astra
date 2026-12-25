# Polymarket API notes

Behaviour of the Polymarket APIs that is missing from the official documentation, or easy to get wrong. The facts were checked against the live API in September 2026 with small programs in [probes](../apps/backend/src/probes) and with recorded messages. Lines marked _(documentation)_ are not tested here and are listed because they are easy to miss. The API changes without notice, so check again before you rely on a detail. The numbers in the examples are invented.

This is not official documentation.

## Orders

**The order id is known before you send the order.** `orderID` in the answer is the EIP-712 hash of the order. After a broken connection you can ask for the order by this hash. Code: [order-signing.ts](../apps/backend/src/venues/polymarket/order-signing.ts).

**Deposit wallets need a wrapped signature.** The order is signed by the owner key as an ERC-7739 `TypedDataSign` message. The exchange domain is `Polymarket CTF Exchange`, version `2`. The wallet domain is `DepositWallet`, version `1`.

**Body of `POST /order`:**

```json
{
  "deferExec": false,
  "order": {
    "salt": 0,
    "maker": "0x…",
    "signer": "0x…",
    "tokenId": "…",
    "makerAmount": "…",
    "takerAmount": "…",
    "side": "BUY",
    "expiration": "0",
    "signatureType": 3,
    "timestamp": "…",
    "metadata": "0x…",
    "builder": "0x…",
    "signature": "0x…"
  },
  "orderType": "GTC",
  "owner": "<API key>"
}
```

`postOnly` is added only when it is `true`. Code: [clob.ts](../apps/backend/src/venues/polymarket/clob.ts).

**All of `live`, `matched`, `delayed` and `unmatched` mean that the order was accepted.** A fill-or-kill or fill-and-kill order that finds nothing to trade with is answered with HTTP 400.

**An order can be signed in advance.** Orders with a `timestamp` up to one hour in the past were accepted. Older ones were not tested.

**Good-till-date orders end one minute early.** The venue stops an order 60 seconds before its `expiration`, and `expiration` must be at least three minutes ahead.

**Sizes and minimums.** The rules depend on whether the order rests or trades at once:

| Order                    | Minimum                                                   | Precision                           |
| ------------------------ | --------------------------------------------------------- | ----------------------------------- |
| Resting (GTC, GTD)       | `orderMinSize` of the market, in **shares**, at any price | Depends on the tick size            |
| Buy that trades at once  | 1 USD                                                     | USD: 2 decimals, shares: 5 decimals |
| Sell that trades at once | None found                                                | 0.01 share                          |

With `orderMinSize` 5, a resting order for 4.99 shares is refused. A market buy for 1 USD that yields 1.25 shares is accepted.

**Self-trades are prevented by refusing the new order.** An order that would match an order of the same API key gets `order <hash> crosses the book`. The resting order stays. Two keys of the same wallet were not tested.

**Taker delay.** Some markets, mostly short crypto markets, hold an order that would trade at once for a short time before matching. The market info of the CLOB shows this with the flag `itode`, without the length. The flag is set per market and can change, so read it and do not derive it from the category.

## Fills and fees

**Formula.** `fee = shares × rate × (p × (1 − p)) ^ exponent`. Rate and exponent come from the market's `feeSchedule`. Makers pay nothing. `fee_rate_bps` in trade messages is `"0"` or empty and must not be used.

**Rounding.** The fee is calculated once per fill at its average price and truncated to 5 decimals, not rounded. Example: 25 shares at 0.31 with rate 0.04 and exponent 1 give 0.2139 USD exactly. A result of 0.0123456 is charged as 0.01234. Code: [fees.ts](../apps/backend/src/engine/accounting/fees.ts).

**Prices can have more than 6 decimals.** If a buy of YES is matched with a buy of NO, the price of a maker can look like `0.309999999987`. Keep the original text and round only for display.

**Bought shares are not available at once.** For about one to three seconds after a fill, until it is settled on chain, a sell of these shares is refused with `not enough balance`. The same order is accepted a moment later.

**A trade message can overtake the order's own answer.** The user channel sometimes reports a fill a few milliseconds before the HTTP answer to the order arrives.

## Reading orders and trades

- `GET /data/orders` shows only orders of the API key that asks. A wallet with two keys needs two requests.
- `GET /data/trades?after=T` returns trades strictly later than `T`. Ask from an earlier time and remove duplicates.
- The last page of a CLOB list has the cursor `LTE=`.
- The REST order book is sorted with the best price **last** on both sides.
- The Data API wraps lists in `{ "data": … }` and rounds sizes to 4 decimals. For exact balances, read the token contract.
- The Data API follows the exchange with a delay. Right after a trade it still shows the old position.

## Heartbeat

`POST /v1/heartbeats` turns on a dead-man switch. If the next beat does not arrive in time (about 10 seconds, checked every 5), the venue cancels the open orders.

- The switch belongs to the **API key**. Orders that another key of the same wallet placed are not affected.
- It fires **once**. After that, new orders stay open without a heartbeat until the next beat is sent.
- Each answer contains the id for the next beat. After a wrong id, the HTTP 400 answer contains the expected one, so the chain can be repaired without a pause.

Code: [heartbeat-chain.ts](../apps/backend/src/engine/accounts/heartbeat-chain.ts).

## Market WebSocket

**Large subscriptions fail silently.** One message with 700 tokens (56 KB) worked. One with 800 tokens (64 KB) got no books, no error and no close. With 100 tokens per message, one connection served 5,000 tokens. Wait for a snapshot of each token instead of assuming that a subscription succeeded.

**The first message has a different shape.** The first books arrive as an array, later ones as single objects. The later ones can lack `tick_size`.

**The book hash cannot be verified.** The algorithm is not published. The best prices in each `price_change` are a usable check of a local book.

**That check needs patience.** `best_bid_ask` arrives _before_ the `price_change` that explains it. All `price_change` messages of one match already carry the best prices after the whole match. A local book is wrong only if the difference stays. This project waits one second. Code: [market-ws.ts](../apps/backend/src/venues/polymarket/market-ws.ts).

**Slow readers are disconnected** with close code 1013 and the reason "slow consumer".

## Transport

HTTP/2 against HTTP/1.1, same host, one warm connection, 20 orders each:

| Milliseconds    | HTTP/1.1 p50 / slowest | HTTP/2 p50 / slowest |
| --------------- | ---------------------- | -------------------- |
| `POST /order`   | 71 / 148               | 61 / 70              |
| `DELETE /order` | 58 / 65                | 57 / 126             |

The sample is small and the absolute values depend on the location of the client. The first request on a new connection was about 8 to 16 ms slower, so keep connections open. TLS ends at a nearby edge server, therefore a TCP ping says nothing about order latency.

## Gamma

- `clobTokenIds`, `outcomes` and `outcomePrices` are strings that contain JSON.
- `startDate` is the time when the market was created. The window of a short market starts at `eventStartTime`.
- `/markets/keyset` returns only open markets unless `closed=true` is set, also when you ask for specific condition ids. A market that closed early seems to disappear.
- The page limit is 100. A filter with several values repeats the key.
- A market can be resolved on chain many minutes before `closed` becomes `true`.
- Markets of a short series have predictable slugs, for example `btc-updown-15m-<start in unix seconds>`.

Code: [gamma.ts](../apps/backend/src/venues/polymarket/gamma.ts).

## Reference prices (PolyBolt)

PolyBolt is the WebSocket service for reference prices. Up/Down markets are resolved with `price.crypto.twap`, a 60-second average, and not with the spot price in `price.crypto` _(documentation)_. The two can point to different winners when the price is close to the start value.

A connection that breaks a protocol rule is closed with 4008 _(documentation)_. An immediate reconnect makes it worse; this project waits 30 to 60 seconds. Code: [polybolt.ts](../apps/backend/src/venues/feeds/polybolt.ts).

## Relayer and redemption

- `/nonce` and `/deployed` are public. They answer 200 also with a wrong key, so they cannot be used to check relayer credentials.
- Redemption goes to the collateral adapter, not to the conditional tokens contract.
- A market that ends without a winner pays 0.50 USD for each share of either side _(documentation)_.

Code: [relayer.ts](../apps/backend/src/venues/polymarket/relayer.ts).
