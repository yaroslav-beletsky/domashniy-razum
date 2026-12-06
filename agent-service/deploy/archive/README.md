# Устаревшие overlays — не применять

Промежуточные `admin-listeners.prod.compose.yml`, `admin-listeners.ha.compose.yml`, `admin-bind-wildcard.compose.yml` и `admin-bind-loopback.compose.yml` удалены из рабочего набора. Они были нужны при первом разделении админки. Старые копии на Mac mini — часть истории и отката, не набор для новой выкладки: они могут опубликовать контейнерный порт Facade.

Итоговый overlay — [`../facade-private.compose.yml`](../facade-private.compose.yml); порядок файлов — в [инструкции](../../../docs/station-admin-split.md).
