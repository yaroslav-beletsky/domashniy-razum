"""Константы интеграции. Секретов здесь нет."""

DOMAIN = "station_llm"

CONF_HOST = "host"
CONF_PORT = "port"
CONF_TOKEN = "token"
CONF_CA_PEM = "ca_pem"
CONF_WRITES = "writes_enabled"

CONF_STATION_ID = "station_id"
CONF_DEVICE = "device"

SUBENTRY_STATION = "station"

DEFAULT_PORT = 4120
SCAN_INTERVAL_SECONDS = 60
EVENTS_ACTIVE_SECONDS = 2
EVENTS_IDLE_SECONDS = 30
EVENTS_ACTIVE_WINDOW_SECONDS = 30

PLATFORMS = ["sensor", "select", "button", "number"]

LINK_ONLINE = "online"
LINK_OBSERVED = "observed"
LINK_UNKNOWN = "unknown"

ATTR_BRIDGE_ID = "bridge_id"
ATTR_STATION_ID = "station_id"
