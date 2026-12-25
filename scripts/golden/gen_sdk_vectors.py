"""Golden vectors for the self-written Polymarket client.

Generated from the official Python client (`polymarket_client` 0.11.0, reference only — it is not a
dependency of Astra) in a throw-away virtualenv outside the repo:

    python3 -m venv /tmp/sdkvenv && /tmp/sdkvenv/bin/pip install polymarket_client==0.11.0
    /tmp/sdkvenv/bin/python scripts/golden/gen_sdk_vectors.py > apps/backend/test/fixtures/polymarket/sdk-golden.json

The test signers are keccak256("astra-test-signer-<n>") — throw-away keys derived at runtime, never funded.
"""

import json
import random
from decimal import Decimal

from eth_account import Account
from eth_account.messages import encode_typed_data
from eth_utils.crypto import keccak

from polymarket._internal.actions.orders.context import MIN_SUPPORTED_TICK_SIZE
from polymarket._internal.actions.orders.limit import _compute_limit_order_amounts
from polymarket._internal.actions.orders.market import _compute_market_order_amounts
from polymarket._internal.actions.orders.typed_data import build_order_signature, build_order_typed_data
from polymarket._internal.actions.orders.types import BYTES32_ZERO, UnsignedOrder
from polymarket._internal.actions.relayer.calls import TransactionCall
from polymarket._internal.actions.relayer.signing.deposit_wallet import sign_deposit_wallet_batch
from polymarket._internal.environment import PRODUCTION_CONFIG
from polymarket._internal.hmac import build_hmac_signature
from polymarket._internal.l1_auth import sign_api_key_auth
from polymarket._internal.wallet import derive_beacon_deposit_wallet_address, derive_uups_deposit_wallet_address

rng = random.Random(20260926)
cfg = PRODUCTION_CONFIG
TICKS = ["0.1", "0.01", "0.005", "0.0025", "0.001", "0.0001"]


def test_key(n: int) -> str:
    return "0x" + keccak(f"astra-test-signer-{n}".encode()).hex()


def micros(d: Decimal) -> str:
    return str(int(d * 1_000_000))


def grid_price(tick: Decimal) -> Decimal:
    steps = int((Decimal(1) - tick) / tick)
    return tick * rng.randint(1, steps - 0)


def amounts():
    out = []
    for tick_s in TICKS:
        tick = Decimal(tick_s)
        for _ in range(60):
            price = grid_price(tick)
            if price > Decimal(1) - tick:
                continue
            side = rng.choice(["BUY", "SELL"])
            size = Decimal(rng.randint(1, 50_000_000)) / Decimal(10) ** rng.choice([0, 2, 4, 6])
            if size <= 0:
                continue
            case = {"type": "LIMIT", "side": side, "tickSize": tick_s, "price": micros(price), "size": micros(size)}
            try:
                maker, taker = _compute_limit_order_amounts(price=price, size=size, side=side, tick_size=tick)
                case.update(makerAmount=str(maker), takerAmount=str(taker))
            except Exception as e:  # noqa: BLE001
                case.update(error=str(e))
            if case.get("makerAmount") in ("0", None) or case.get("takerAmount") == "0":
                case.pop("makerAmount", None); case.pop("takerAmount", None); case["error"] = "zero"
            out.append(case)
        for _ in range(60):
            price = grid_price(tick)
            if price > Decimal(1) - tick:
                continue
            side = rng.choice(["BUY", "SELL"])
            amount = Decimal(rng.randint(1, 5_000_000)) / Decimal(10) ** rng.choice([0, 2, 3, 6])
            case = {"type": "MARKET", "side": side, "tickSize": tick_s, "price": micros(price), "amount": micros(amount)}
            maker, taker = _compute_market_order_amounts(amount=amount, price=price, side=side, tick_size=tick)
            error = None
            if maker <= 0 or taker <= 0:
                error = "zero"
            elif side == "BUY":
                # Protected BUY check, exactly as `_build_protected_market_order_draft`.
                pn, pd = price.as_integer_ratio()
                tn, td = MIN_SUPPORTED_TICK_SIZE.as_integer_ratio()
                nn, nd = pn * td + tn * pd, pd * td
                if maker * nd >= taker * nn:
                    error = "too_small"
            if error:
                case["error"] = error
            else:
                case.update(makerAmount=str(maker), takerAmount=str(taker))
            out.append(case)
    # Edge cases: tiny amounts and prices near the bounds (protected-BUY rejections, rounding to zero).
    for tick_s in TICKS:
        tick = Decimal(tick_s)
        for _ in range(40):
            price = Decimal(1) - tick * rng.randint(1, 5) if rng.random() < 0.5 else tick * rng.randint(1, 5)
            side = rng.choice(["BUY", "SELL"])
            amount = Decimal(rng.randint(1, 300)) / Decimal(100)
            case = {"type": "MARKET", "side": side, "tickSize": tick_s, "price": micros(price), "amount": micros(amount)}
            maker, taker = _compute_market_order_amounts(amount=amount, price=price, side=side, tick_size=tick)
            error = None
            if maker <= 0 or taker <= 0:
                error = "zero"
            elif side == "BUY":
                pn, pd = price.as_integer_ratio()
                tn, td = MIN_SUPPORTED_TICK_SIZE.as_integer_ratio()
                if maker * (pd * td) >= taker * (pn * td + tn * pd):
                    error = "too_small"
            if error:
                case["error"] = error
            else:
                case.update(makerAmount=str(maker), takerAmount=str(taker))
            out.append(case)
        for size_s in ["0.001", "0.009", "0.01", "0.015", "1.999999"]:
            price = grid_price(tick)
            size = Decimal(size_s)
            case = {"type": "LIMIT", "side": "BUY", "tickSize": tick_s, "price": micros(price), "size": micros(size)}
            maker, taker = _compute_limit_order_amounts(price=price, size=size, side="BUY", tick_size=tick)
            if maker <= 0 or taker <= 0:
                case["error"] = "zero"
            else:
                case.update(makerAmount=str(maker), takerAmount=str(taker))
            out.append(case)
    # Fixed reference values: $10 at 0.52, LIMIT and MARKET.
    out.append({"type": "LIMIT", "side": "BUY", "tickSize": "0.01", "price": "520000", "size": "10000000", "makerAmount": "5200000", "takerAmount": "10000000"})
    out.append({"type": "MARKET", "side": "BUY", "tickSize": "0.01", "price": "520000", "amount": "10000000", "makerAmount": "10000000", "takerAmount": "19230700"})
    return out


def wallets():
    out = []
    for n in range(1, 6):
        acct = Account.from_key(test_key(n))
        out.append({
            "signerSeed": f"astra-test-signer-{n}",
            "signer": acct.address,
            "beacon": derive_beacon_deposit_wallet_address(acct.address, cfg.wallet_derivation),
            "uups": derive_uups_deposit_wallet_address(acct.address, cfg.wallet_derivation),
        })
    return out


def eip712_digest(typed):
    signable = encode_typed_data(full_message=typed)
    # EIP-191 v1: 0x19 0x01 ‖ domainSeparator ‖ hashStruct(message)
    return "0x" + keccak(b"\x19\x01" + signable.header + signable.body).hex()


def orders():
    out = []
    for n in range(1, 4):
        acct = Account.from_key(test_key(n))
        wallet = derive_beacon_deposit_wallet_address(acct.address, cfg.wallet_derivation)
        for i in range(4):
            neg = i % 2 == 1
            side = "BUY" if i < 2 else "SELL"
            token_id = str(rng.getrandbits(255) | (1 << 200))
            order = UnsignedOrder(
                chain_id=137,
                builder=BYTES32_ZERO,
                exchange_address=cfg.neg_risk_exchange if neg else cfg.standard_exchange,
                expiration=0,
                maker=wallet,
                maker_amount=rng.randint(1, 10**9),
                metadata=BYTES32_ZERO,
                order_type="GTC",
                salt=rng.getrandbits(53),
                side=side,
                signature_type=3,
                signer=wallet,
                taker_amount=rng.randint(1, 10**9),
                timestamp=1790000000000 + rng.randint(0, 10**9),
                token_id=token_id,
            )
            typed = build_order_typed_data(order)
            signed = acct.sign_typed_data(full_message=typed)
            inner = "0x" + signed.signature.hex()
            final = build_order_signature(order, inner)
            # Order hash (= exchange orderID): the plain `Order` typed data under the exchange domain.
            std = {
                "types": {"EIP712Domain": typed["types"]["EIP712Domain"], "Order": typed["types"]["Order"]},
                "primaryType": "Order",
                "domain": typed["domain"],
                "message": typed["message"]["contents"],
            }
            out.append({
                "signerSeed": f"astra-test-signer-{n}",
                "negRisk": neg,
                "exchange": order.exchange_address,
                "wallet": wallet,
                "salt": order.salt,
                "tokenId": token_id,
                "makerAmount": str(order.maker_amount),
                "takerAmount": str(order.taker_amount),
                "side": side,
                "timestamp": str(order.timestamp),
                "typedDataSignDigest": eip712_digest(typed),
                "orderHash": eip712_digest(std),
                "innerSignature": inner,
                "signature": final,
            })
    return out


def clob_auth():
    out = []
    for n, (ts, nonce) in enumerate([(1790000000, 0), (1790000123, 7)], start=1):
        acct = Account.from_key(test_key(n))
        sig = sign_api_key_auth(acct, chain_id=137, timestamp=ts, nonce=nonce)
        out.append({"signerSeed": f"astra-test-signer-{n}", "address": acct.address, "timestamp": ts, "nonce": nonce, "signature": sig.signature if str(sig.signature).startswith("0x") else "0x" + str(sig.signature)})
    return out


def hmacs():
    out = []
    secrets_ = ["dGVzdC1zZWNyZXQtMDEyMzQ1Njc4OWFiY2RlZg==", "c2VjcmV0LXdpdGgtdXJsc2FmZS0-Pz8_", "YWJj"]
    cases = [
        ("GET", "/balance-allowance", None),
        ("POST", "/order", '{"deferExec":false,"order":{"salt":1},"orderType":"GTC","owner":"k"}'),
        ("DELETE", "/order", '{"orderID":"0xabc"}'),
    ]
    for i, sec in enumerate(secrets_):
        for method, path, body in cases:
            ts = 1790000000 + i
            out.append({"hmacB64": sec, "timestamp": ts, "method": method, "path": path, "body": body,
                        "signature": build_hmac_signature(secret=sec, timestamp=ts, method=method, path=path, body=body)})
    return out


def relayer_batches():
    out = []
    acct = Account.from_key(test_key(1))
    wallet = derive_beacon_deposit_wallet_address(acct.address, cfg.wallet_derivation)
    calls = [
        TransactionCall(to="0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB",
                        data="0x095ea7b3000000000000000000000000e111180000d2663c0091e4f400237545b87b996bffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
                        value=0),
        TransactionCall(to="0x4D97DCd97eC945f40cF65F87097ACe5EA0476045",
                        data="0xa22cb465000000000000000000000000ada100db00ca00073811820692005400218fce1f0000000000000000000000000000000000000000000000000000000000000001",
                        value=0),
    ]
    sig = sign_deposit_wallet_batch(acct, wallet=wallet, calls=calls, nonce="5", deadline="1790000600", chain_id=137)
    out.append({"signerSeed": "astra-test-signer-1", "wallet": wallet, "nonce": "5", "deadline": "1790000600",
                "calls": [{"target": c.to, "value": str(c.value), "data": c.data} for c in calls], "signature": sig})
    return out


print(json.dumps({
    "_source": "polymarket_client 0.11.0 via scripts/golden/gen_sdk_vectors.py (seed 20260926)",
    "amounts": amounts(),
    "wallets": wallets(),
    "orders": orders(),
    "clobAuth": clob_auth(),
    "hmac": hmacs(),
    "relayerBatch": relayer_batches(),
}, indent=1))
