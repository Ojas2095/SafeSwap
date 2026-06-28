"""ERC-7683 CrossChainOrder contract — written before the implementation (TDD)."""
import pytest

from safeswap.intent_7683 import CrossChainOrder, eip712_typed_data, validate


def order(**kw):
    d = dict(
        user="0x" + "11" * 20,
        origin_chain_id=1,
        open_deadline=1_700_000_000,
        fill_deadline=1_700_003_600,
        order_data_type="SafeSwapOrder",
        from_token="ETH",
        to_token="USDC",
        amount_in=2.0,
        min_amount_out=6700.0,
        origin_chain="Ethereum",
        dest_chain="Base",
    )
    d.update(kw)
    return CrossChainOrder(**d)


# ---- round-trip -------------------------------------------------------------

def test_order_round_trips_through_dict():
    o = order()
    d = o.to_dict()
    import json
    json.dumps(d)  # must be JSON serializable
    back = CrossChainOrder.from_dict(d)
    assert back == o


def test_to_dict_carries_all_fields():
    o = order()
    d = o.to_dict()
    for key in (
        "user", "origin_chain_id", "open_deadline", "fill_deadline",
        "order_data_type", "from_token", "to_token", "amount_in",
        "min_amount_out", "origin_chain", "dest_chain",
    ):
        assert key in d


# ---- EIP-712 typed data -----------------------------------------------------

def test_typed_data_has_required_top_level_keys():
    td = eip712_typed_data(order(), chain_id=1, verifying_contract="0x" + "ab" * 20)
    for key in ("domain", "types", "primaryType", "message"):
        assert key in td


def test_typed_data_domain_is_well_formed():
    vc = "0x" + "ab" * 20
    td = eip712_typed_data(order(), chain_id=1, verifying_contract=vc)
    dom = td["domain"]
    assert dom["chainId"] == 1
    assert dom["verifyingContract"] == vc
    assert "name" in dom and "version" in dom


def test_typed_data_types_include_eip712domain_and_primary_type():
    td = eip712_typed_data(order(), chain_id=1, verifying_contract="0x" + "ab" * 20)
    assert "EIP712Domain" in td["types"]
    primary = td["primaryType"]
    assert primary in td["types"]
    # each type entry is a list of {name, type} field descriptors
    for field in td["types"][primary]:
        assert "name" in field and "type" in field


def test_typed_data_message_fields_match_the_order():
    o = order()
    td = eip712_typed_data(o, chain_id=1, verifying_contract="0x" + "ab" * 20)
    msg = td["message"]
    assert msg["user"] == o.user
    assert msg["originChainId"] == o.origin_chain_id
    assert msg["openDeadline"] == o.open_deadline
    assert msg["fillDeadline"] == o.fill_deadline


# ---- validation -------------------------------------------------------------

def test_validate_passes_a_good_order():
    assert validate(order()) == []


def test_validate_rejects_inverted_deadlines():
    errs = validate(order(open_deadline=1_700_003_600, fill_deadline=1_700_000_000))
    assert errs
    assert any("deadline" in e.lower() for e in errs)


def test_validate_rejects_equal_deadlines():
    # open_deadline >= fill_deadline is invalid
    errs = validate(order(open_deadline=1_700_000_000, fill_deadline=1_700_000_000))
    assert any("deadline" in e.lower() for e in errs)


def test_validate_rejects_negative_amount_in():
    errs = validate(order(amount_in=-1.0))
    assert any("amount" in e.lower() for e in errs)


def test_validate_rejects_zero_amount_in():
    errs = validate(order(amount_in=0.0))
    assert any("amount" in e.lower() for e in errs)


def test_validate_rejects_non_positive_min_amount_out():
    assert any("min_amount_out" in e.lower() or "min amount out" in e.lower()
               for e in validate(order(min_amount_out=0.0)))
    assert validate(order(min_amount_out=-5.0))
