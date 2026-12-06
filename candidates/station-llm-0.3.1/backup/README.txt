Копия двух файлов custom_components/tests/ (репозиторий station-llm на MacBook) до правки под основное дерево.
Снята: 2026-12-06 03:19:24 MSK. Причина: заглушка ui не знала homeassistant.config_entries и entity_registry, manifest ожидает 0.3.2.
Состав: 2 файла; хеши в SHA256SUMS.

Дополнено 2026-12-06 (второй проход, station-llm): в этот же каталог перенесён tests/test_turn_stream.py из
custom_components/tests/ — тест локального прототипа turn-stream (docs/realtime-turn-stream.md; с 0.3.0 заменён
приёмом хода диалога по HTTP). В репозиторном наборе юнит-тестов его больше нет: набор зелёный без него.
Хеш дописан в SHA256SUMS, прежние две строки не менялись.

Дополнено 2026-12-06 (тот же проход): перенесён ha-bridge/tests/turn-stream-card.test.mjs — тест карточки
turn-stream-card.js той же снятой линии turn_stream (docs/realtime-turn-stream.md). Карточки в дереве нет с 0.3.0
(копия — в station_llm-repo-20261206T025013/), тест был красным до правок голоса. В наборе моста его больше нет.
Хеш дописан в SHA256SUMS, прежние три строки не менялись. На месте тест не запускается: его импорт ведёт на
../../custom_components/station_llm/turn-stream-card.js.
