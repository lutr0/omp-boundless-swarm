"""Period recovery, not discovery or planet validation. Run fit, then test on disjoint quarters."""

from pathlib import Path
import numpy as np
from scipy.ndimage import median_filter
from astropy.io import fits
from astropy.timeseries import BoxLeastSquares
import json, sys, hashlib

root = Path.cwd()
checks = [
    "target ID",
    "time order",
    "cadence spacing",
    "duplicate timestamps",
    "quality flags",
    "finite flux",
]


def read_quarters(training):
    chunks = []
    audit = {}
    for entry in Path(__file__).with_name("raw.sha256").read_text().splitlines():
        digest, name = entry.split()
        p = root / name
        with fits.open(p, memmap=True) as f:
            q = f[0].header["QUARTER"]
            if not q or (q <= 11) != training:
                continue
            assert hashlib.sha256(p.read_bytes()).hexdigest() == digest
            target = f[0].header["KEPLERID"]
            assert target == 11904151
            d = f[1].data
            assert f[1].header["BJDREFI"] == 2454833
            t, y = d["TIME"], d["PDCSAP_FLUX"].astype(float)
            valid = np.isfinite(t) & np.isfinite(y) & (d["SAP_QUALITY"] == 0)
            t, y = t[valid], y[valid]
            dt = np.diff(t)
            assert (dt > 0).all() and 0.020 < np.median(dt) < 0.021
            audit[str(q)] = [
                int(target),
                "ascending",
                round(float(np.median(dt) * 1440), 2),
                int(np.sum(dt == 0)),
                int(np.count_nonzero(d["SAP_QUALITY"])),
                int(np.isfinite(d["PDCSAP_FLUX"]).sum()),
            ]
            # Local trend removed within each continuous stretch, never across quarters.
            for seg in np.split(np.arange(len(t)), np.where(dt > 0.35)[0] + 1):
                if len(seg) < 110:
                    continue
                x = y[seg]
                yy = 1e6 * (x / median_filter(x, size=101, mode="reflect") - 1)
                ok = np.abs(yy) < 1800
                chunks.append(np.stack([t[seg][ok], yy[ok]]))
    return *np.hstack(chunks), audit


def scan(t, y, a, b, width, step):
    search = BoxLeastSquares(t, y)
    grid = 1 / np.arange(1 / b, 1 / a, step)
    p = search.power(grid, width, oversample=6)
    best = p.period[p.power.argmax()]
    q = search.power(1 / np.linspace(1 / best - step, 1 / best + step, 121), width, oversample=24)
    i = int(q.power.argmax())
    return {k: float(q[k][i]) for k in ["period", "transit_time", "duration", "depth"]}


def phase(t, m):
    p = m["period"]
    return (t - m["transit_time"] + 0.5 * p) % p - 0.5 * p


def profile(t, y, m, window):
    x = phase(t, m) * 24
    bins = np.linspace(-window, window, 81)
    return [
        round(float(np.median(y[(x >= a) & (x < b)])), 1) if ((x >= a) & (x < b)).any() else None
        for a, b in zip(bins, bins[1:])
    ]


def save(name, data):
    (root / name).write_text(json.dumps(data, allow_nan=False, indent=1) + "\n")


def fit():
    t, y, audit = read_quarters(True)
    inner = scan(t, y, 0.5, 3, [0.06, 0.075, 0.095], 0.000035)
    outer = scan(t, y, 3, 90, [0.16, 0.21, 0.26, 0.31], 0.00006)
    period = inner["period"]
    clean = np.abs(phase(t, inner)) > 0.07
    remasked = scan(t[clean], y[clean], 3, 90, [0.16, 0.21, 0.26, 0.31], 0.00006)
    print("Inner, long-period peak, repeated after masking:", inner, outer, remasked, flush=True)
    assert len(audit) == 10 and abs(remasked["period"] - outer["period"]) < 0.01
    assert abs(remasked["period"] - round(remasked["period"] / period) * period) > 0.02
    save(
        "fit.json",
        dict(
            checks=checks,
            audit=audit,
            training=len(t),
            inner=inner,
            outer=outer,
            masked=remasked,
            fastCurve=profile(t, y, inner, 5),
            curve=profile(t[clean], y[clean], remasked, 12),
            segment=[round(float(v), 1) for v in y[1000:1480]],
        ),
    )


def split():
    m = json.loads((root / "fit.json").read_text())
    ep = m["masked"]
    t, y, _ = read_quarters(True)
    keep = abs(phase(t, m["inner"])) > 0.07
    t, y = t[keep], y[keep]
    profiles = []
    depths = []
    for offset in range(2):
        candidate = ep | dict(
            period=2 * ep["period"], transit_time=ep["transit_time"] + offset * ep["period"]
        )
        profiles.append(profile(t, y, candidate, 12))
        depths.append(round(float(-np.median(y[abs(phase(t, candidate)) < 0.1])), 1))
    assert max(depths) > 200 and abs(min(depths)) < 100
    save("split.json", dict(depths=depths, profiles=profiles))


def refine():
    m = json.loads((root / "fit.json").read_text())
    ep = m["masked"]
    t, y, _ = read_quarters(True)
    keep = abs(phase(t, m["inner"])) > 0.07
    p = ep["period"] * 2
    best = scan(t[keep], y[keep], p - 0.5, p + 0.5, [0.21, 0.24, 0.26, 0.28, 0.30], 0.000005)
    print("Finer grid at double period:", best)
    assert best["depth"] > 1.7 * ep["depth"]
    save("refined.json", best)


def test():
    m = json.loads((root / "fit.json").read_text())
    ep = json.loads((root / "refined.json").read_text())
    t, y, _ = read_quarters(False)
    usable = np.abs(phase(t, m["inner"])) > 0.07
    t, y = t[usable], y[usable]
    centers = ep["transit_time"] + np.arange(100) * ep["period"]
    rows = []
    for center in centers[(centers >= t.min()) & (centers <= t.max())]:
        dist = abs(t - center)
        a = y[dist < 0.10]
        b = y[(dist > 0.18) & (dist < 0.5)]
        if len(a) < 5 or len(b) < 10:
            continue
        depth = np.median(b) - np.median(a)
        rows.append([round(float(center), 3), round(float(depth), 1)])
    print("Covered predictions [BKJD, depth in ppm]:", rows)
    # Fixed pass rule: at least four covered events and median depth > 200 ppm at each.
    assert len(rows) >= 4 and all(d > 200 for _, d in rows)
    off = ep | {"transit_time": ep["transit_time"] + 1.5}
    assert abs(np.median(y[abs(phase(t, off)) < 0.1])) < 100
    save("test.json", dict(events=rows, curve=profile(t, y, ep, 12), observations=len(t)))


if __name__ == "__main__":
    {"fit": fit, "split": split, "refine": refine, "test": test}[sys.argv[1]]()
