"""Bounded, process-local protocol. No HA state or persistence."""

import hmac
import json
import re
import secrets
import time
import unicodedata

from cryptography.exceptions import InvalidSignature

BASE = "/api/station_llm/dialogue-push/v1"
DOMAIN = f"station-llm-dialogue-v1\nPOST\n{BASE}/snapshot\n".encode()
TARGET_ID = 10
TARGET_DEVICE = "192.168.88.27-5555"
STATIONS = {1: "192.168.88.48-5555", 2: "192.168.88.79-5555", 10: TARGET_DEVICE}
MAX_BODY = 32_000
MAX_AGE = 900_000
LEASE = 25.0
CHALLENGE_TTL = 20.0
MAX_CHALLENGES = 8


def hex_value(value, size):
    return isinstance(value, str) and len(value) == size and re.fullmatch(r"[0-9a-f]+", value) is not None


def _unique(items):
    result = {}
    for k, v in items:
        if k in result:
            raise ValueError
        result[k] = v
    return result


def _payload(raw, now, station):
    data = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
    if not isinstance(data, dict) or set(data) != {
        "v", "station_id", "device", "captured_ms", "source", "heard", "speech", "openclaw_final"
    }:
        raise ValueError
    captured = data["captured_ms"]
    if (type(data["v"]) is not int or data["v"] != 1 or type(data["station_id"]) is not int
        or data["station_id"] != station or data["device"] != STATIONS[station] or data["source"] != "voice_audit"
        or data["openclaw_final"] is not None or type(captured) is not int or not now - 20_000 <= captured <= now + 5_000):
        raise ValueError
    for field, cap in (("heard", 300), ("speech", 1000)):
        rows = data[field]
        if not isinstance(rows, list) or len(rows) > 5:
            raise ValueError
        for row in rows:
            if not isinstance(row, dict) or set(row) != {"ts_ms", "text"}:
                raise ValueError
            stamp, text = row["ts_ms"], row["text"]
            if (type(stamp) is not int or not 1 <= stamp <= captured or stamp < captured - MAX_AGE
                or not isinstance(text, str) or not text.strip() or len(text) > cap
                or any(unicodedata.category(c) in {"Cc", "Cf", "Cs"} for c in text)):
                raise ValueError
    # Keep only rows still inside the window at acceptance, even with clock skew.
    for field in ("heard", "speech"):
        data[field] = [row for row in data[field] if row["ts_ms"] > now - MAX_AGE]
    return data


class PushStore:
    def __init__(self, public_key, clock=time.monotonic, wall=lambda: time.time_ns() // 1_000_000, *, station=TARGET_ID):
        self.station = station
        self.key = public_key
        self.clock = clock
        self.wall = wall
        self.epoch = secrets.token_bytes(32)
        self.counter = 0
        self.challenges = {}
        self.snapshot = None
        self.accepted = 0

    def challenge(self):
        if self.key is None:
            return None
        now = self.clock()
        self.challenges = {nonce: state for nonce, state in self.challenges.items() if state[0] > now}
        if len(self.challenges) >= MAX_CHALLENGES:
            return None
        self.counter += 1
        nonce = hmac.digest(self.epoch, str(self.counter).encode(), "sha256").hex()
        self.challenges[nonce] = (now + CHALLENGE_TTL, self.counter)
        return nonce

    def ingest(self, nonce, signature, raw):
        # Called on Core's event loop without await: validate, consume, publish atomically.
        if self.key is None or not hex_value(nonce, 64) or not hex_value(signature, 128) or not 0 < len(raw) <= MAX_BODY:
            return False
        state = self.challenges.get(nonce)
        if state is None or state[0] <= self.clock() or state[1] <= self.accepted:
            return False
        try:
            self.key.verify(bytes.fromhex(signature), DOMAIN + nonce.encode() + b"\n" + raw)
            doc = _payload(raw, self.wall(), self.station)
        except (InvalidSignature, ValueError, RecursionError):
            return False
        if state[0] <= self.clock():
            return False
        self.accepted = state[1]
        self.challenges = {n: item for n, item in self.challenges.items() if item[1] > self.accepted}
        now = self.wall()
        left = min([LEASE, *((row["ts_ms"] + MAX_AGE - now) / 1000
            for field in ("heard", "speech") for row in doc[field])])
        self.snapshot = (self.clock() + max(0, left), doc)
        return True

    def expire(self):
        if self.snapshot and self.snapshot[0] <= self.clock():
            self.snapshot = None

    def read(self):
        self.expire()
        if not self.snapshot:
            return None
        until, doc = self.snapshot
        age_limit = self.wall() - MAX_AGE
        ttl = int((until - self.clock()) * 1000)
        heard = [row for row in doc["heard"] if row["ts_ms"] > age_limit]
        speech = [row for row in doc["speech"] if row["ts_ms"] > age_limit]
        ttl = min([ttl, *(row["ts_ms"] - age_limit for row in heard + speech)])
        return {k: doc[k] for k in ("station_id", "device", "source", "openclaw_final", "captured_ms")} | {
            "heard": heard, "speech": speech, "ttl_ms": max(0, ttl)}
