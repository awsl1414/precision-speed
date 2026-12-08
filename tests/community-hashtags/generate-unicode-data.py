"""从 Unicode 18.0.0 的 UCD.zip 重新生成共享规则表。"""

import io
import itertools
import pathlib
import sys
import zipfile


def records(content):
    for line in content.splitlines():
        value = line.partition("#")[0].strip()
        if value:
            yield [field.strip() for field in value.split(";")]


def codepoints(field):
    first, _, last = field.partition("..")
    return range(int(first, 16), int(last or first, 16) + 1)


def ranges_text(values):
    rows = {}
    for value, points in itertools.groupby(sorted(values), key=values.__getitem__):
        first = last = next(points)
        ranges = rows.setdefault(value, [])
        for point in points:
            if point != last + 1:
                ranges.append(f"{first:X}" if first == last else f"{first:X}-{last:X}")
                first = point
            last = point
        ranges.append(f"{first:X}" if first == last else f"{first:X}-{last:X}")
    return "\n".join(
        f"{value} " + " ".join(ranges[index:index + 12])
        for value, ranges in rows.items()
        for index in range(0, len(ranges), 12)
    )


def mappings_text(records):
    rows = [f"{point:X}:" + ":".join(parts.split()) for point, parts in records]
    return "\n".join(" ".join(rows[index:index + 10]) for index in range(0, len(rows), 10))


def properties(read, path, predicate, value):
    return {
        point: value(fields)
        for fields in records(read(path))
        if predicate(fields)
        for point in codepoints(fields[0])
    }


with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    def read(path):
        return archive.read(path).decode("utf-8")

    if "CaseFolding-18.0.0.txt" not in read("CaseFolding.txt").splitlines()[0]:
        raise SystemExit("需要 Unicode 18.0.0 的 UCD.zip")

    latin = properties(read, "Scripts.txt", lambda row: row[1] == "Latin", lambda _: True)
    ignorable = properties(
        read, "DerivedCoreProperties.txt", lambda row: row[1] == "Default_Ignorable_Code_Point", lambda _: True,
    )
    categories = {}
    combining_classes = {}
    decompositions = []
    range_start = 0
    for fields in records(read("UnicodeData.txt")):
        code, name, category, combining_class, _, decomposition = fields[:6]
        point = int(code, 16)
        if name.endswith(", First>"):
            range_start = point
            continue
        start = range_start if name.endswith(", Last>") else point
        for codepoint in range(start, point + 1):
            if category.startswith("L") and codepoint not in ignorable:
                categories[codepoint] = "letter"
            elif category == "Nd":
                categories[codepoint] = "digit"
            elif category.startswith("M"):
                categories[codepoint] = "mark"
            if combining_class != "0":
                combining_classes[codepoint] = combining_class
        if decomposition and not decomposition.startswith("<"):
            decompositions.append((point, decomposition))

    exclusions = properties(
        read, "DerivedNormalizationProps.txt", lambda row: row[1] == "Full_Composition_Exclusion", lambda _: "excluded",
    )
    grapheme = properties(
        read, "auxiliary/GraphemeBreakProperty.txt", lambda row: row[1] not in ("LV", "LVT"), lambda row: row[1],
    )
    conjunct = properties(read, "DerivedCoreProperties.txt", lambda row: row[1] == "InCB", lambda row: row[2])
    pictographic = properties(
        read, "emoji/emoji-data.txt", lambda row: row[1] == "Extended_Pictographic", lambda _: "pictographic",
    )
    case_folds = [
        (int(point, 16), mapping)
        for point, status, mapping, _ in records(read("CaseFolding.txt"))
        if status in ("C", "F") and int(point, 16) in latin
    ]

tables = {
    "characterKindData": ranges_text(categories),
    "combiningClassData": ranges_text(combining_classes),
    "canonicalDecompositionData": mappings_text(decompositions),
    "compositionExclusionData": ranges_text(exclusions),
    "graphemeBreakData": ranges_text(grapheme),
    "indicConjunctBreakData": ranges_text(conjunct),
    "extendedPictographicData": ranges_text(pictographic),
    "latinCaseFoldData": mappings_text(case_folds),
}
source_file = pathlib.Path(__file__).resolve().parents[2] / "shared/community/topic-name.ts"
source = source_file.read_text(encoding="utf-8")
start_marker = "// Unicode 18.0 数据开始\n"
end_marker = "// Unicode 18.0 数据结束\n"
head, _, remainder = source.partition(start_marker)
_, _, tail = remainder.partition(end_marker)
data = "\n".join(f"const {name} = `{contents}`\n" for name, contents in tables.items())
generated = f"{head}{start_marker}{data}{end_marker}{tail}"
if sys.argv[1:] == ["--check"]:
    if source != generated:
        raise SystemExit("共享规则表与 Unicode 18.0.0 数据不一致")
elif not sys.argv[1:]:
    source_file.write_text(generated, encoding="utf-8")
else:
    raise SystemExit("参数只接受 --check")
