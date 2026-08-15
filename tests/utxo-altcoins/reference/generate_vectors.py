#!/usr/bin/env python3
"""Independent, no-network UTXO vector generator.

This oracle deliberately uses Python hashlib plus coincurve/libsecp256k1, not
ARX's bitcoinjs-lib/tiny-secp256k1 runtime. Every key is SHA-256-derived from an
ARX test-domain label and every prevout is fictitious, so none is a user key or
a key copied from a historical transaction.
"""

from __future__ import annotations

import hashlib
import json
import struct

from coincurve import PrivateKey


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def sha256d(data: bytes) -> bytes:
    return sha256(sha256(data))


def hash160(data: bytes) -> bytes:
    return hashlib.new("ripemd160", sha256(data)).digest()


def compact_size(value: int) -> bytes:
    if value < 0xFD:
        return bytes([value])
    if value <= 0xFFFF:
        return b"\xfd" + struct.pack("<H", value)
    if value <= 0xFFFFFFFF:
        return b"\xfe" + struct.pack("<I", value)
    return b"\xff" + struct.pack("<Q", value)


def push(data: bytes) -> bytes:
    if len(data) >= 0x4C:
        raise ValueError("fixture push exceeds direct-push range")
    return bytes([len(data)]) + data


def p2pkh(public_key: bytes) -> bytes:
    return bytes.fromhex("76a914") + hash160(public_key) + bytes.fromhex("88ac")


def p2wpkh(public_key: bytes) -> bytes:
    return bytes.fromhex("0014") + hash160(public_key)


def p2sh(redeem_script: bytes) -> bytes:
    return bytes.fromhex("a914") + hash160(redeem_script) + bytes.fromhex("87")


def synthetic_key(label: str) -> bytes:
    key = sha256(f"ARX never-funded UTXO vector 2026-07-30::{label}".encode())
    PrivateKey(key)  # fail if the deterministic scalar is invalid
    return key


def fake_txid(label: str) -> str:
    return sha256(f"ARX fictitious prevout::{label}".encode()).hex()


def serialize_input(txid: str, vout: int, script_sig: bytes, sequence: int) -> bytes:
    return (
        bytes.fromhex(txid)[::-1]
        + struct.pack("<I", vout)
        + compact_size(len(script_sig))
        + script_sig
        + struct.pack("<I", sequence)
    )


def serialize_output(value: int, script: bytes) -> bytes:
    return struct.pack("<Q", value) + compact_size(len(script)) + script


def serialize_tx(
    version: int,
    inputs: list[dict],
    outputs: list[dict],
    locktime: int,
    witnesses: list[list[bytes]] | None = None,
) -> bytes:
    encoded = struct.pack("<i", version)
    if witnesses is not None:
        encoded += b"\x00\x01"
    encoded += compact_size(len(inputs))
    for txin in inputs:
        encoded += serialize_input(
            txin["txid"], txin["vout"], txin["script_sig"], txin["sequence"]
        )
    encoded += compact_size(len(outputs))
    for txout in outputs:
        encoded += serialize_output(txout["value"], txout["script"])
    if witnesses is not None:
        for stack in witnesses:
            encoded += compact_size(len(stack))
            for item in stack:
                encoded += compact_size(len(item)) + item
    return encoded + struct.pack("<I", locktime)


def legacy_sighash(
    version: int,
    txid: str,
    vout: int,
    script_code: bytes,
    sequence: int,
    outputs: list[dict],
    locktime: int,
    hash_type: int,
) -> bytes:
    unsigned = serialize_tx(
        version,
        [
            {
                "txid": txid,
                "vout": vout,
                "script_sig": script_code,
                "sequence": sequence,
            }
        ],
        outputs,
        locktime,
    )
    return sha256d(unsigned + struct.pack("<I", hash_type))


def bip143_sighash(
    version: int,
    txid: str,
    vout: int,
    script_code: bytes,
    value: int,
    sequence: int,
    outputs: list[dict],
    locktime: int,
    hash_type: int,
) -> bytes:
    outpoint = bytes.fromhex(txid)[::-1] + struct.pack("<I", vout)
    serialized_outputs = b"".join(
        serialize_output(txout["value"], txout["script"]) for txout in outputs
    )
    preimage = (
        struct.pack("<i", version)
        + sha256d(outpoint)
        + sha256d(struct.pack("<I", sequence))
        + outpoint
        + compact_size(len(script_code))
        + script_code
        + struct.pack("<Q", value)
        + struct.pack("<I", sequence)
        + sha256d(serialized_outputs)
        + struct.pack("<I", locktime)
        + struct.pack("<I", hash_type)
    )
    return sha256d(preimage)


def make_vector(
    *,
    name: str,
    chain_id: str,
    network_id: str,
    address_type: str,
    sighash_mode: str,
    sighash_type: int,
    sequence: int,
    input_value: int,
    output_values: tuple[int, int],
    derivation_path: str,
) -> dict:
    private_key = synthetic_key(name)
    public_key = PrivateKey(private_key).public_key.format(compressed=True)
    recipient_key = synthetic_key(name + "::recipient")
    recipient_public = PrivateKey(recipient_key).public_key.format(compressed=True)
    change_key = synthetic_key(name + "::change")
    change_public = PrivateKey(change_key).public_key.format(compressed=True)
    if chain_id == "litecoin" and address_type == "native-segwit":
        outputs = [
            {"value": output_values[0], "script": p2wpkh(recipient_public)},
            {"value": output_values[1], "script": p2wpkh(change_public)},
        ]
    else:
        outputs = [
            {"value": output_values[0], "script": p2pkh(recipient_public)},
            {"value": output_values[1], "script": p2pkh(change_public)},
        ]
    redeem_script = p2wpkh(public_key)
    if address_type == "legacy":
        prevout_script = p2pkh(public_key)
        script_code = prevout_script
    elif address_type == "nested-segwit":
        prevout_script = p2sh(redeem_script)
        script_code = p2pkh(public_key)
    else:
        prevout_script = redeem_script
        script_code = p2pkh(public_key)
    txid = fake_txid(name)
    version = 1
    vout = 7
    locktime = 0
    if sighash_mode == "forkid" or address_type != "legacy":
        digest = bip143_sighash(
            version,
            txid,
            vout,
            script_code,
            input_value,
            sequence,
            outputs,
            locktime,
            sighash_type,
        )
    else:
        digest = legacy_sighash(
            version,
            txid,
            vout,
            script_code,
            sequence,
            outputs,
            locktime,
            sighash_type,
        )
    signature = PrivateKey(private_key).sign(digest, hasher=None) + bytes(
        [sighash_type & 0xFF]
    )
    if address_type == "legacy":
        script_sig = push(signature) + push(public_key)
        witnesses = None
    elif address_type == "nested-segwit":
        script_sig = push(redeem_script)
        witnesses = [[signature, public_key]]
    else:
        script_sig = b""
        witnesses = [[signature, public_key]]
    inputs = [
        {
            "txid": txid,
            "vout": vout,
            "script_sig": script_sig,
            "sequence": sequence,
        }
    ]
    signed = serialize_tx(version, inputs, outputs, locktime, witnesses)
    stripped = serialize_tx(version, inputs, outputs, locktime)
    calculated_txid = sha256d(stripped)[::-1].hex()
    return {
        "name": name,
        "chainId": chain_id,
        "networkId": network_id,
        "transactionVersion": version,
        "sighashMode": sighash_mode,
        "sighashType": sighash_type,
        "privateKeyHex": private_key.hex(),
        "derivationPath": derivation_path,
        "input": {
            "txid": txid,
            "vout": vout,
            "valueAtomic": str(input_value),
            "scriptPubKeyHex": prevout_script.hex(),
            "addressType": address_type,
            "sequence": sequence,
        },
        "outputs": [
            {"valueAtomic": str(txout["value"]), "scriptPubKeyHex": txout["script"].hex()}
            for txout in outputs
        ],
        "expectedSignedHex": signed.hex(),
        "expectedTxid": calculated_txid,
    }


VECTORS = [
    make_vector(
        name="dogecoin-legacy-never-funded",
        chain_id="dogecoin",
        network_id="dogecoin-mainnet",
        address_type="legacy",
        sighash_mode="legacy",
        sighash_type=0x01,
        sequence=0xFFFFFFFF,
        input_value=5_000_000_000,
        output_values=(1_250_000_000, 3_749_000_000),
        derivation_path="m/44'/3'/0'/0/0",
    ),
    make_vector(
        name="litecoin-legacy-never-funded",
        chain_id="litecoin",
        network_id="litecoin-mainnet",
        address_type="legacy",
        sighash_mode="legacy",
        sighash_type=0x01,
        sequence=0xFFFFFFFE,
        input_value=8_000_000,
        output_values=(3_000_000, 4_997_000),
        derivation_path="m/44'/2'/0'/0/0",
    ),
    make_vector(
        name="litecoin-nested-segwit-rbf-never-funded",
        chain_id="litecoin",
        network_id="litecoin-mainnet",
        address_type="nested-segwit",
        sighash_mode="legacy",
        sighash_type=0x01,
        sequence=0xFFFFFFFD,
        input_value=9_000_000,
        output_values=(4_000_000, 4_997_500),
        derivation_path="m/49'/2'/0'/0/0",
    ),
    make_vector(
        name="litecoin-native-segwit-never-funded",
        chain_id="litecoin",
        network_id="litecoin-mainnet",
        address_type="native-segwit",
        sighash_mode="legacy",
        sighash_type=0x01,
        sequence=0xFFFFFFFE,
        input_value=10_000_000,
        output_values=(5_000_000, 4_998_000),
        derivation_path="m/84'/2'/0'/0/0",
    ),
    make_vector(
        name="bitcoin-cash-forkid-never-funded",
        chain_id="bitcoin-cash",
        network_id="bitcoin-cash-mainnet",
        address_type="legacy",
        sighash_mode="forkid",
        sighash_type=0x41,
        sequence=0xFFFFFFFF,
        input_value=7_000_000,
        output_values=(2_000_000, 4_999_000),
        derivation_path="m/44'/145'/0'/0/0",
    ),
]


if __name__ == "__main__":
    print(json.dumps(VECTORS, indent=2))
