#!/usr/bin/env python3
"""Offline TT1 window parser. No hardware, API, or application-control access.

Example:
  python3 app/scripts/analyze-trajectory-timing.py \
    --log baseline=BASELINE_LOG --log bounded=BOUNDED_LOG \
    --select baseline:1:quiet --select baseline:2:load \
    --select bounded:1:quiet --select bounded:2:load \
    --model app/.dist/smoothness-20261113/compiler-baseline.json --out OUT_DIR

Histogram quantiles are bucket bounds. Finite controlled reads cannot establish
an arbitrary-load hard latency bound. Window identity includes the log path.
"""
import argparse
import hashlib
import json
import math
import re
import tempfile
from pathlib import Path

DIST_NAMES = ("apply_interval", "sample_to_apply")
EXPECTED = {"cfg", "count", "io", "bus"} | {
    f"{kind}:{name}{suffix}" for name in DIST_NAMES
    for kind, suffix in (("dist", ""), ("hist", ":0"), ("hist", ":8"))
}
CONSTRAINTS = [
    "Apply interval is physical APPLY-to-APPLY cadence; sample_to_apply is phase-sample-to-APPLY age. Do not add them as independent errors.",
    "Bus postencode includes setup, transfer, final publication and interrupts; it is not pure wire time.",
    "Histograms only locate quantiles within power-of-two cycle buckets; maxima and means come from exact aggregate counters.",
    "A finite quiet/read-burst campaign is an observed workload comparison, not proof of a hard bound under arbitrary traffic.",
    "Regular exposed-path command slopes are numerical voltage scales, not measured mirror velocity; intentional knees/reset and physical filtering are excluded.",
]


def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from strings(item)
    elif isinstance(value, dict):
        for item in value.values():
            yield from strings(item)


def log_lines(text):
    try:
        value = json.loads(text)
    except (ValueError, TypeError):
        for line in text.splitlines():
            try:
                value = json.loads(line)
            except (ValueError, TypeError):
                yield line
            else:
                yield from strings(value)
    else:
        yield from strings(value)


def read_windows(path):
    """Keep a single firmware log's window IDs separate from every other path."""
    windows = {}
    for ordinal, candidate in enumerate(log_lines(path.read_text(errors="replace")), 1):
        for line in candidate.splitlines():
            clean = re.sub(r"\x1b\[[0-9;]*m", "", line)
            found = re.search(r"\bTT1\s+w=(\d+)\s+(.*)", clean)
            if not found:
                continue
            window = windows.setdefault(int(found[1]), {
                "records": {}, "issues": [], "duplicates": 0, "observedLines": 0,
            })
            window["observedLines"] += 1
            body = found[2]
            fields = dict(re.findall(r"(\w+)=([^\s]+)", body))
            if "dist" in fields:
                slot = f"dist:{fields['dist']}"
            elif body.startswith("hist="):
                slot = f"hist:{fields.get('hist')}:{fields.get('first')}"
            else:
                slot = body.split()[0]
            if slot not in EXPECTED:
                window["issues"].append(f"Unrecognized TT1 record at item {ordinal}: {slot}")
            elif slot in window["records"]:
                if window["records"][slot] == fields:
                    window["duplicates"] += 1
                else:
                    window["issues"].append(f"Conflicting duplicate {slot}; possible reused window ID in one log")
            else:
                window["records"][slot] = fields
    return windows


def quantile_bucket(bins, count, q, hz):
    if not count:
        return None
    rank = math.ceil(q * count)
    cumulative = 0
    for index, amount in enumerate(bins):
        cumulative += amount
        if cumulative >= rank:
            lower = None if index == 0 else 2 ** (index + 7)
            upper = None if index == 15 else 2 ** (index + 8)
            return {
                "nearestRank": rank, "bucketIndex": index,
                "lowerInclusiveCycles": 0 if index == 0 else None,
                "lowerExclusiveCycles": lower, "upperInclusiveCycles": upper,
                "lowerInclusiveUs": 0 if index == 0 else None,
                "lowerExclusiveUs": None if lower is None else lower * 1e6 / hz,
                "upperInclusiveUs": None if upper is None else upper * 1e6 / hz,
                "upperIsUnbounded": upper is None,
            }
    raise ValueError("Histogram total does not reach quantile rank")


def summarize_window(window_id, raw):
    missing = sorted(EXPECTED - raw["records"].keys())
    result = {
        "windowId": window_id, "complete": not missing,
        "recordCount": len(raw["records"]), "observedLines": raw["observedLines"],
        "identicalDuplicateLines": raw["duplicates"], "missingRecords": missing,
        "issues": list(raw["issues"]), "warnings": [], "raw": raw["records"],
    }
    if missing or result["issues"]:
        result["usable"] = False
        return result
    records = raw["records"]
    try:
        cfg = records["cfg"]
        hz = int(cfg["hz"])
        if hz <= 0 or cfg["hist"] != "pow2cycles8..22,inf":
            raise ValueError("Invalid CPU Hz or unrecognized histogram definition")
        us = lambda cycles: cycles * 1e6 / hz
        integer_record = lambda key: {k: int(v) for k, v in records[key].items() if k != "unit"}
        counts, io, bus = (integer_record(key) for key in ("count", "io", "bus"))
        if any(records[key].get("unit") != "cycles" for key in ("io", "bus")):
            raise ValueError("Expected cycle units for io and bus")
        result.update({
            "cpuHz": hz,
            "rx": {"mode": cfg["rx"], "bytesPerPass": int(cfg["bytes"]), "packetsPerPass": int(cfg["packets"])},
            "counterScope": cfg.get("scope", "legacy-unspecified"),
            "reportsDropped": int(cfg["dropped"]), "counts": counts,
            "io": {**io, "handlerMaxUs": us(io["handler_max"]), "txMaxUs": us(io["tx_max"])},
            "bus": {**bus, "prepareMeanUs": us(bus["prep_sum"]) / bus["n"] if bus["n"] else None,
                    "prepareMaxUs": us(bus["prep_max"]),
                    "postencodeMeanUs": us(bus["postencode_sum"]) / bus["n"] if bus["n"] else None,
                    "postencodeMaxUs": us(bus["postencode_max"])},
        })
        distributions = {}
        for name in DIST_NAMES:
            # dist=NAME is nonnumeric, so read its numeric fields explicitly.
            record = records[f"dist:{name}"]
            dist = {key: int(record[key]) for key in ("n", "min", "max", "sum")}
            if record.get("unit") != "cycles":
                raise ValueError(f"Expected cycle units for {name}")
            bins = sum(([int(v) for v in records[f"hist:{name}:{part}"]["bins"].split(",")] for part in (0, 8)), [])
            if len(bins) != 16 or sum(bins) != dist["n"]:
                raise ValueError(f"{name} histogram count mismatch")
            if dist["n"] and not dist["min"] * dist["n"] <= dist["sum"] <= dist["max"] * dist["n"]:
                raise ValueError(f"{name} aggregate sum outside min/max bounds")
            distributions[name] = {
                "count": dist["n"], "minUs": us(dist["min"]) if dist["n"] else None,
                "maxUs": us(dist["max"]) if dist["n"] else None,
                "meanUs": us(dist["sum"]) / dist["n"] if dist["n"] else None,
                "sumCycles": dist["sum"], "histogramCounts": bins,
                "histogramUpperThresholdExceedances": [{"upperInclusiveCycles": 2**(index+8), "upperInclusiveUs": us(2**(index+8)), "countAbove": sum(bins[index+1:]), "fractionAbove": sum(bins[index+1:])/dist["n"] if dist["n"] else None} for index in range(15)],
                "quantileBucketBounds": {f"p{q*100:g}": quantile_bucket(bins, dist["n"], q, hz) for q in (.5, .95, .99, .999, .9999)},
            }
        result["distributions"] = distributions
        if counts["eval"] != counts["commit"] + counts["noop"]:
            result["warnings"].append("Playing evaluation count differs from commit + noop")
        if distributions["sample_to_apply"]["count"] != counts["commit"]:
            result["warnings"].append("Age count differs from playing commits")
        if bus["n"] != counts["commit"]:
            result["warnings"].append("Bus burst count differs from playing commits")
        if counts["long_gap"]:
            result["warnings"].append("Some APPLY intervals were excluded because DWT multi-wrap is ambiguous")
        if result["reportsDropped"]:
            result["warnings"].append("An earlier frozen report was overwritten; this is not a complete campaign history")
    except (KeyError, TypeError, ValueError) as error:
        result["issues"].append(str(error))
    result["usable"] = not result["issues"]
    return result


def add_model_scale(window, model):
    if not window["usable"] or model is None:
        return
    age = window["distributions"]["sample_to_apply"]
    scales = {}
    for eye in model["results"]:
        slope = eye.get("activeCommandSlopeMaxAxisVoltsPerUs", {}).get("max")
        if slope is None:
            continue
        scales[eye["side"]] = {
            "regularExposedCommandSlopeMaxMvPerUs": slope * 1000,
            "meanAgeTimesSlopeMv": None if age["meanUs"] is None else slope * age["meanUs"] * 1000,
            "maxAgeTimesSlopeMv": None if age["maxUs"] is None else slope * age["maxUs"] * 1000,
            "maxIntervalTimesSlopeMv": None if window["distributions"]["apply_interval"]["maxUs"] is None else slope * window["distributions"]["apply_interval"]["maxUs"] * 1000,
            "held20usCombinedModelMaxMv": eye["heldCommandCombinedMaxAxisErrorV"]["20"]["max"] * 1000,
        }
    window["modelContext"] = {
        "referenceHoldUs": 20, "eyes": scales,
        "interpretation": "Age/interval×slope are conditional regular-branch command-change scales, not measured errors or whole-run bounds. Aggregates do not locate the maximum interval within exposure or phase. Do not apply across a knee/reset, add cadence to age, or add either scale to the combined held-command model.",
    }


def analyze(logs, selections, model=None):
    output = {"schema": "foveacam.tt1-analysis.v1", "constraints": CONSTRAINTS, "logs": [], "selectedWindows": []}
    lookup = {}
    seen_paths = set()
    for label, path in logs:
        path = path.resolve()
        if path in seen_paths or label in lookup:
            raise ValueError("Each label and resolved firmware log path must be unique")
        seen_paths.add(path)
        windows = [summarize_window(key, value) for key, value in sorted(read_windows(path).items())]
        for window in windows:
            add_model_scale(window, model)
        record = {"label": label, "logPath": str(path), "sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "windows": windows}
        output["logs"].append(record)
        lookup[label] = record
    for label, number, condition in selections:
        record = lookup[label]
        window = next((w for w in record["windows"] if w["windowId"] == number), None)
        if window is None:
            raise ValueError(f"Missing selected window {label}:{number}")
        output["selectedWindows"].append({"label": label, "logPath": record["logPath"], "condition": condition, **window})
    return output


def markdown(output):
    lines = ["# TT1 observed timing windows", "", "All timing values below are µs. Quantiles remain bucket bounds; these observations do not establish a hard bound.", "", "| Log / window | Condition | RX | Interval mean / max | Interval p95 bucket | Age mean / max | Prep / postencode mean | Packets |", "| --- | --- | --- | --- | --- | --- | --- | ---: |"]
    fmt = lambda value: "—" if value is None else f"{value:.3f}"
    rows = output["selectedWindows"] or [{"label": record["label"], "condition": "unassigned", **window} for record in output["logs"] for window in record["windows"]]
    for row in rows:
        if not row["usable"]:
            lines.append(f"| {row['label']} / {row['windowId']} | {row['condition']} | unusable | — | — | — | — | — |")
            continue
        interval, age = (row["distributions"][name] for name in DIST_NAMES)
        q = interval["quantileBucketBounds"]["p95"]
        bounds = "—" if q is None else f"{'[' if q['lowerExclusiveUs'] is None else '('}{fmt(q['lowerInclusiveUs'] if q['lowerExclusiveUs'] is None else q['lowerExclusiveUs'])}, {'∞' if q['upperIsUnbounded'] else fmt(q['upperInclusiveUs'])}{')' if q['upperIsUnbounded'] else ']'}"
        lines.append(f"| {row['label']} / {row['windowId']} | {row['condition']} | {row['rx']['mode']} | {fmt(interval['meanUs'])} / {fmt(interval['maxUs'])} | {bounds} | {fmt(age['meanUs'])} / {fmt(age['maxUs'])} | {fmt(row['bus']['prepareMeanUs'])} / {fmt(row['bus']['postencodeMeanUs'])} | {row['io']['packets']} |")
    lines += ["", *[f"- {constraint}" for constraint in CONSTRAINTS], ""]
    return "\n".join(lines)


def self_test():
    bins = "0,0,0,0,0,0,0,0"
    text = "\n".join([
        "TT1 w=1 cfg hz=600000000 rx=bounded bytes=256 packets=1 hist=pow2cycles8..22,inf dropped=0",
        "TT1 w=1 count eval=3 commit=3 noop=0 armed_eval=1 armed_commit=1 long_gap=0",
        "TT1 w=1 io packets=7 handler_max=1200 tx_calls=3 tx_bytes=64 tx_max=600 unit=cycles",
        "TT1 w=1 bus n=3 prep_sum=1800 prep_max=600 postencode_sum=3600 postencode_max=1200 unit=cycles",
        "TT1 w=1 dist=apply_interval n=2 min=6000 max=12000 sum=18000 unit=cycles",
        "TT1 w=1 hist=apply_interval first=0 bins=0,0,0,0,0,1,1,0",
        f"TT1 w=1 hist=apply_interval first=8 bins={bins}",
        "TT1 w=1 dist=sample_to_apply n=3 min=600 max=600 sum=1800 unit=cycles",
        "TT1 w=1 hist=sample_to_apply first=0 bins=0,0,3,0,0,0,0,0",
        f"TT1 w=1 hist=sample_to_apply first=8 bins={bins}",
    ])
    with tempfile.TemporaryDirectory() as folder:
        a, b = Path(folder)/"baseline.log", Path(folder)/"bounded.json"
        a.write_text(text.replace("rx=bounded", "rx=unbounded")); b.write_text(json.dumps({"events": text.splitlines()}))
        result = analyze([("baseline", a), ("bounded", b)], [("baseline", 1, "quiet"), ("bounded", 1, "load")])
        assert len(result["selectedWindows"]) == 2
        w = result["logs"][0]["windows"][0]
        assert w["usable"] and w["distributions"]["apply_interval"]["meanUs"] == 15
        q = w["distributions"]["apply_interval"]["quantileBucketBounds"]["p95"]
        assert q["lowerExclusiveCycles"] == 8192 and q["upperInclusiveCycles"] == 16384
        assert w["bus"]["prepareMeanUs"] == 1 and w["bus"]["postencodeMeanUs"] == 2
        b.write_text("\n".join(text.splitlines()[:-1]))
        assert not analyze([("incomplete", b)], [])["logs"][0]["windows"][0]["usable"]
        b.write_text(text + "\nTT1 w=1 bus n=3 prep_sum=0 prep_max=0 postencode_sum=0 postencode_max=0 unit=cycles")
        assert not analyze([("conflict", b)], [])["logs"][0]["windows"][0]["usable"]
    print(json.dumps({"selfTest": "PASS", "checks": ["CPU conversion and bucket bounds", "same window ID in separate firmware logs", "missing/conflicting record rejection"]}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--log", action="append", default=[], metavar="LABEL=PATH")
    parser.add_argument("--select", action="append", default=[], metavar="LABEL:WINDOW:CONDITION")
    parser.add_argument("--model", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        self_test(); return
    if not args.log or args.out is None:
        parser.error("--log and --out are required")
    logs = [(label, Path(path)) for label, path in (item.split("=", 1) for item in args.log)]
    selections = [(label, int(number), condition) for label, number, condition in (item.split(":", 2) for item in args.select)]
    model = json.loads(args.model.read_text()) if args.model else None
    output = analyze(logs, selections, model)
    if args.model:
        output['modelReference'] = {'path': str(args.model.resolve()), 'sha256': hashlib.sha256(args.model.read_bytes()).hexdigest(), 'archivedControllerReadback': model.get('provenance', {}).get('controllerReadback'), 'caution': 'Historical numerical reference, not an independent controller-state measurement for each TT1 window.'}
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out/"timing-analysis.json").write_text(json.dumps(output, indent=2, allow_nan=False)+"\n")
    (args.out/"timing-summary.md").write_text(markdown(output))
    print(json.dumps({"analysis": str(args.out/"timing-analysis.json"), "summary": str(args.out/"timing-summary.md"), "selectedWindows": len(output["selectedWindows"]), "usableSelectedWindows": sum(w["usable"] for w in output["selectedWindows"])}))
    if any(not window["usable"] for window in output["selectedWindows"]):
        raise SystemExit(2)

if __name__ == "__main__":
    main()
