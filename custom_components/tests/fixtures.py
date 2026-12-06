"""Снимок трёх домашних станций в форме ответа адаптера. Секретов нет."""

BRIDGE_ID = "station-llm-test"
TOKEN = "ha-bridge-test-token-value"
CA_PEM = """-----BEGIN CERTIFICATE-----
MIICrzCCAZegAwIBAgIBATANBgkqhkiG9w0BAQsFADAbMRkwFwYDVQQDDBBzdGF0
aW9uLWxsbS10ZXN0MB4XDTI2MTIwMTEyMjU0OVoXDTI2MTIwMjEyMjU0OVowGzEZ
MBcGA1UEAwwQc3RhdGlvbi1sbG0tdGVzdDCCASIwDQYJKoZIhvcNAQEBBQADggEP
ADCCAQoCggEBALLbOJxU14rbd2JJ+irHBGcgCXkhq1YeiSm/AKkVaetQ6rSAZN69
bJJMLnhlSGQcvHzbW9tit31doPI+wtAlMYPXX/kKs8Sr7LONnsonKfgihg45xEIg
W6PMpNOo2yCLBioAxTbUOU4op4ot+0OuzgkoozgaRsi9OJEB4VB9CqNDMeEnrBml
ieMpbRZL+qTbfCj2sSH89TLCIlBbKUpuaonFph8ppQblMclp4p8Y3ub5UUfbW+hh
MFQXnB8Aj0MmyrxgR9/nmWqCmOdbUs9CYbCipjZDe98Z/WoLViyEjhrdvoVgnhkX
dXgXSWw7Q/PVRqZQB7gPbjXtVA7qGOLt4fECAwEAATANBgkqhkiG9w0BAQsFAAOC
AQEArZ7ZGGtcNBggr1zHyw6arFdcpUmsUTr7Nz2HALdwvRMobqrmqVmYJ4QuHpuc
RKGXOAo/pHXld9B88WSz3AUM8hB6e+oLQdjtvI5dN+yBBys4JKZ2ISXRzohcQTXY
pgZs47QL1mzcgfs9cVk+9lN2Ve2ToYAuGfNWNrKaBwCxKjV1m1NVjJdjOiy5tXI3
DaxQKNHRIrelHH4Z0eqCxU/zmB6lZG+lmKiiSr/U/7t6Wxw7n20h+LX0RjIPQQ+M
HGJvEhK0R+AvP2lqTaQJ44QacmtYY+gc2jtS9pHRoy13b7yuVGLYnbXJlmUte0yt
2YFrvxcFXL/cCHTRaExckBGbVA==
-----END CERTIFICATE-----
"""

STATIONS = [
    {
        "id": 1,
        "device": "192.168.88.48-5555",
        "address": "192.168.88.48",
        "name": "Кабинет",
        "room": "Кабинет",
        "agent": {"id": 1, "slug": "home"},
        "alfred_mode": "off",
        "brain": "legacy",
        "model": {"value": "litellm/home", "source": "agent", "agent_id": 1},
        "voice": {"value": None, "source": "unknown"},
        "link": "unknown",
        "last_activity": None,
        "capabilities": {"volume": False, "speech_test": False},
    },
    {
        "id": 2,
        "device": "192.168.88.79-5555",
        "address": "192.168.88.79",
        "name": "Детская",
        "room": "Детская",
        "agent": {"id": 1, "slug": "home"},
        "alfred_mode": "shadow",
        "brain": "legacy",
        "model": {"value": "litellm/home", "source": "agent", "agent_id": 1},
        "voice": {"value": "ermil", "source": "agent", "agent_id": 1},
        "link": "unknown",
        "last_activity": None,
        "capabilities": {"volume": False, "speech_test": False},
    },
    {
        "id": 10,
        "device": "192.168.88.27-5555",
        "address": "192.168.88.27",
        "name": "Гостинная",
        "room": "Гостинная",
        "agent": {"id": 1, "slug": "home"},
        "alfred_mode": "off",
        "brain": "openclaw",
        "model": {"value": "litellm/home", "source": "agent", "agent_id": 1},
        "voice": {"value": None, "source": "unknown"},
        "link": "observed",
        "last_activity": {"at": "2026-12-01T10:00:00+00:00", "source": "audit", "event": "voice.final"},
        "capabilities": {"volume": False, "speech_test": False},
    },
]


def describe_payload() -> dict:
    return {"bridge_id": BRIDGE_ID, "api_version": "1", "writes_enabled": True}


def stations_payload(available: bool = True, stations: list | None = None) -> dict:
    return {
        "bridge_id": BRIDGE_ID,
        "available": available,
        "error": None if available else "мост недоступен",
        "stations": list(STATIONS if stations is None else stations),
    }
