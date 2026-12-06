#!/bin/sh
# CA и сертификат адаптера для HA Core 2026.11.3 (Python 3.14).
# Без keyCertSign и Authority Key Identifier на CA и на листе цепочка отвергается.
# SAN — IP хоста Mac mini, не адрес контейнера: HA ходит на 192.168.88.207:4120.
#
# Расширения задаются конфигом, не флагом -addext: на Mac mini LibreSSL 3.3.6,
# на машине разработки OpenSSL 4. Конфиг понимают оба.
#
# Пишет только в каталог секретов прода, права 0600. В репозиторий не кладёт.
# Ничего не печатает, кроме путей и результата проверки.
#
#   sh scripts/issue-bridge-cert.sh
# Повторный запуск перезаписывает файлы. Старые не копирует.

set -eu

DEST="${HA_BRIDGE_SECRETS:-$HOME/Documents/docker/station-llm-prod/secrets/ha-bridge}"
IP="${HA_BRIDGE_SAN_IP:-192.168.88.207}"
DAYS="${HA_BRIDGE_CERT_DAYS:-825}"

case "$IP" in
  192.168.88.*) ;;
  *) echo "отказ: SAN должен быть адресом 192.168.88.0/24, сейчас $IP" >&2; exit 1 ;;
esac

command -v openssl >/dev/null || { echo "нет openssl" >&2; exit 1; }

mkdir -p "$DEST/tls"
chmod 700 "$DEST" "$DEST/tls"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

cat > "$TMP/ca.cnf" <<EOF
[req]
distinguished_name=dn
x509_extensions=v3_ca
prompt=no
[dn]
CN=station-llm-ha-bridge-ca
[v3_ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
EOF

cat > "$TMP/leaf.cnf" <<EOF
subjectAltName=IP:$IP
extendedKeyUsage=serverAuth
keyUsage=digitalSignature,keyEncipherment
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
EOF

openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$TMP/ca.key" -out "$TMP/ca.crt" -days "$DAYS" \
  -config "$TMP/ca.cnf" >/dev/null 2>&1

openssl req -newkey rsa:2048 -nodes \
  -keyout "$TMP/bridge.key" -out "$TMP/bridge.csr" \
  -subj "/CN=$IP" >/dev/null 2>&1

openssl x509 -req -in "$TMP/bridge.csr" \
  -CA "$TMP/ca.crt" -CAkey "$TMP/ca.key" -CAcreateserial \
  -out "$TMP/bridge.crt" -days "$DAYS" -extfile "$TMP/leaf.cnf" \
  >/dev/null 2>&1

# LibreSSL 3.3.6 не умеет openssl x509 -ext и иначе принимает verify -CAfile.
# Сверяем текст: SAN, keyCertSign у CA, AKI листа равен SKI этого CA.
if ! openssl x509 -in "$TMP/bridge.crt" -noout -text | grep -q "IP Address:$IP"; then
  echo "отказ: в сертификате нет SAN IP:$IP" >&2
  exit 1
fi
if ! openssl x509 -in "$TMP/ca.crt" -noout -text | grep -q "Certificate Sign"; then
  echo "отказ: у CA нет keyCertSign" >&2
  exit 1
fi
# OpenSSL 4 печатает голый hex. LibreSSL 3 добавляет префикс keyid:.
leaf_aki=$(openssl x509 -in "$TMP/bridge.crt" -noout -text | awk '/Authority Key Identifier/{getline; gsub(/[: ]/,""); gsub(/keyid/,""); print}')
ca_ski=$(openssl x509 -in "$TMP/ca.crt" -noout -text | awk '/Subject Key Identifier/{getline; gsub(/[: ]/,""); gsub(/keyid/,""); print}')
if [ -z "$leaf_aki" ] || [ "$leaf_aki" != "$ca_ski" ]; then
  echo "отказ: AKI листа не совпал с SKI CA" >&2
  exit 1
fi
unset leaf_aki ca_ski

install -m 600 "$TMP/ca.key" "$DEST/tls/ca.key"
install -m 600 "$TMP/ca.crt" "$DEST/tls/ca.crt"
install -m 600 "$TMP/bridge.key" "$DEST/tls/bridge.key"
install -m 600 "$TMP/bridge.crt" "$DEST/tls/bridge.crt"

# CA для Ярослава: отдельный файл 0600 вне git, содержимое в чат не попадает.
install -m 600 "$TMP/ca.crt" "$DEST/ca-for-home-assistant.crt"

echo "записано:"
echo "  $DEST/tls/ca.crt"
echo "  $DEST/tls/ca.key"
echo "  $DEST/tls/bridge.crt"
echo "  $DEST/tls/bridge.key"
echo "  $DEST/ca-for-home-assistant.crt"
echo "проверка: SAN IP:$IP, CA keyCertSign, AKI листа на месте"
