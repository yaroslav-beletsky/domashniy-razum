"""Build a translation-only candidate from the known 0.3.1 release ZIP."""

from hashlib import sha256
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent
BASELINE = ROOT / "out/station_llm-0.3.1.zip"
BASELINE_SHA256 = "5b6b73a14309619b021455e650ced09c153a15e83fda4051fec1b1d4830dfd90"
LABELS = {
    "strings.json": ("Штатный голос", "По умолчанию у синтезатора", "Оксана"),
    "translations/ru.json": ("Штатный голос", "По умолчанию у синтезатора", "Оксана"),
    "translations/en.json": ("Stock voice", "Synthesizer default", "Oksana"),
}


def build() -> None:
    if sha256(BASELINE.read_bytes()).hexdigest() != BASELINE_SHA256:
        raise ValueError("Неизвестный базовый ZIP 0.3.1")
    with ZipFile(BASELINE) as archive:
        base = {name: archive.read(name) for name in archive.namelist()}
    source_files = {file.relative_to(ROOT).as_posix() for file in (ROOT / "station_llm").rglob("*")
                    if file.is_file() and "__pycache__" not in file.parts}
    if source_files != base.keys() or any((ROOT / name).read_bytes() != data for name, data in base.items()):
        raise ValueError("Исходный каталог не совпадает с базовым ZIP 0.3.1")

    output = BASELINE.with_name("station_llm-0.3.1-oksana.zip")
    payloads = base.copy()
    for path, (old, reset, oksana) in LABELS.items():
        name = f"station_llm/{path}"
        before = f'          "default": "{old}"'
        after = f'          "default": "{reset}",\n          "oksana": "{oksana}"'
        text = base[name].decode()
        expected = json.loads(text)
        state = expected["entity"]["select"]["station_voice"]["state"]
        if state["default"] != old or "oksana" in state or text.count(before) != 1:
            raise ValueError(f"Неожиданные подписи в {name}")
        state.update(default=reset, oksana=oksana)
        patched = text.replace(before, after, 1)
        if json.loads(patched) != expected:
            raise ValueError(f"Изменились посторонние подписи в {name}")
        payloads[name] = patched.encode()

    with ZipFile(output, "w") as archive:
        for name, data in sorted(payloads.items()):
            member = ZipInfo(name, (2026, 12, 4, 0, 0, 0))
            member.create_system = 3
            member.external_attr = 0o100644 << 16
            archive.writestr(member, data, compress_type=ZIP_DEFLATED, compresslevel=9)
    output.with_suffix(".zip.sha256").write_text(f"{sha256(output.read_bytes()).hexdigest()}  {output.name}\n")


if __name__ == "__main__":
    build()
