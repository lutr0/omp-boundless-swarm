from draw import *
import draw as g
import numpy as np
from PIL import Image

rng = random.Random(362)
V = {k: v["line"] for k, v in D["voices"].items()}
F = D["fit"]
A = D["split"]
T = D["test"]
navy = "0B0D15"
tile = "171B28"
stroke = "353A4A"
soft = "AEB8CD"
warm = "FFC275"
colors = {
    "Scout": mint,
    "Method": iris,
    "Grid": gold,
    "Search": iris,
    "Tester": blue,
    "Skeptic": gold,
    "Challenge": gold,
    "Orchestrator": lime,
    "Builder": mint,
    "Verifier": blue,
}


def sky():
    start()
    box(0, 0, W, H, navy)
    glow(820, 19, 1120, "313763", 0.32)
    glow(90, 780, 580, "22354A", 0.25)
    for _ in range(730):
        x, y = rng.randrange(W), rng.randrange(H)
        s = rng.random() ** 4
        dot(x, y, 0.24 + s * 0.92, soft, 0.16 + s * 0.45)
        if s > 0.95:
            glow(x, y, 7, blue, 0.18)


def panel(x, y, w, h, col=stroke):
    box(x, y, w, h, tile, 19, col)


def tag(x, y, t, col=soft, align=0, sz=23):
    text(x, y, t, sz, col, "m", align)


def stamp(title, end):
    sky()
    mark(86, 65, 21)
    text(127, 76, title, 32)
    tag(1334, 74, end, soft, 1, 22)
    line(74, 113, 1336, 113, stroke)


def label(name, txt, col=white, size=49):
    start(1290, 98)
    text(645, 69, txt, size, col, "b", 0.5, 1255)
    save(name)


def avatar(x, y, n, col, r=25):
    glow(x, y, r * 2, col, 0.21)
    dot(x, y, r, col)
    dot(x, y, r - 2, navy)
    text(x, y + r * 0.31, n[:2].upper(), r * 0.80, col, "b", 0.5)


def trace(x, y, w, height, values, col, domain):
    for i in range(5):
        line(x, y + i * height / 4, x + w, y + i * height / 4, "31394D", 1, 0.78)
    for i in range(9):
        line(x + i * w / 8, y, x + i * w / 8, y + height, "31394D", 1, 0.54)
    pts = [
        (
            x + j * w / (len(values) - 1),
            y + height * max(0.02, min(0.98, (domain[1] - v) / (domain[1] - domain[0]))),
        )
        for j, v in enumerate(values)
        if v is not None
    ]
    for width, alpha in [(11, 0.08), (5, 0.24), (2.7, 1)]:
        for i, (xx, yy) in enumerate(pts):
            if i:
                g.c.line_to(xx, yy)
            else:
                g.c.move_to(xx, yy)
        g.c.set_line_width(width)
        g.ink(col, alpha)
        g.c.stroke()
    if len(pts) < 100:
        for xx, yy in pts:
            dot(xx, yy, 2.4, col)


def message(key, author, to, body, w=1040, h=146):
    col = colors[author]
    start(w, h)
    panel(2, 2, w - 4, h - 4, col)
    avatar(53, 47, author, col, 26)
    x = text(98, 55, author, 30, col)
    text(x + 18, 55, "→  " + to, 26, soft, "r")
    text(34, 116, body, 38, white, "r", 0, w - 68)
    save(key)


# Deterministic original stellar illustration, not telescope imagery.
sky()
save("sky")
start()
box(0, 0, W, H, navy)
save("void")
start(1024, 1024)
glow(512, 512, 510, "FF712B", 0.5)
glow(512, 512, 364, "FFA65E", 0.92)
glow(512, 512, 300, "FFB666", 1)
save("corona")
N = 1440
u = np.linspace(-1, 1, N, dtype="f")
r = np.sqrt(u[None, :] ** 2 + u[:, None] ** 2)
noise = np.zeros_like(r)
gen = np.random.default_rng(364)
for k, amp in [(9, 0.12), (35, 0.12), (160, 0.22), (370, 0.27), (730, 0.25), (1440, 0.23)]:
    noise += amp * (
        np.asarray(Image.fromarray(gen.random((k, k), dtype="f")).resize((N, N), Image.Resampling.BICUBIC))
        - 0.5
    )
mu = np.sqrt(np.maximum(0, 1 - r * r))
b = np.clip(0.48 + 0.53 * mu + 0.53 * noise, 0, 1.2)
rgba = np.dstack((np.minimum(1, 1.24 * b + 0.1), 0.89 * b**1.45, 0.66 * b**2.3, np.clip((1 - r) * 720, 0, 1)))
Image.fromarray(np.uint8(255 * np.clip(rgba, 0, 1))).save("art/sun.png")
start(160, 160)
glow(80, 80, 80, black, 0.8)
dot(80, 80, 62, "2A1D1A")
dot(80, 80, 60, "070912")
save("planet")
for i, col in enumerate(palette + [lime, red]):
    start(64, 64)
    glow(32, 32, 32, col, 1)
    dot(32, 32, 8, col)
    dot(31, 31, 3, white)
    save("light" + str(i))
start()
mark(96, 76, 24)
text(137, 88, "Boundless Swarm", 32)
tag(1322, 87, "OMP   /   TERN", soft, 1)
mid(688, "Scripted replay   ·   NASA data   ·   Recorded specialist replies", 26, soft, "r")
save("opener")
for i, part in enumerate(["", "Find a second planet", D["goal"]]):
    start(1250, 126)
    box(2, 2, 1246, 122, "0E111B", 18, "484457", 0.96)
    x = text(35, 80, "/swarm", 46, lime, "m")
    x = text(x + 26, 80, part, 49, white, "b", 0, 997)
    box(x + 9, 35, 4, 53, lime)
    save("cmd" + str(i))
stamp("Orchestrator", "RESEARCH   /   KEPLER-10")
mid(206, "Start with the data and the paper.", 54)
save("sources")
for i, (role, cite) in enumerate(
    [
        ("Scout", "NASA  /  MAST   ·   KIC 11904151"),
        ("Method", "Kovács, Zucker & Mazeh   ·   2002"),
        ("Grid", "Astropy  /  Period grid"),
    ]
):
    col = colors[role]
    start(1200, 136)
    panel(1, 1, 1198, 134)
    avatar(54, 50, role, col, 26)
    text(99, 57, role, 30, col)
    text(1154, 53, cite, 24, soft, "r", 1)
    text(99, 110, V[role], 36, white, "r", 0, 1074)
    save("src" + str(i))
stamp("Orchestrator", "SCALE TO THE DATA")
mid(183, "10 quarters. 6 checks each.", 48)
mid(229, "Plus search, archive, testing and review.", 29, soft, "r")
for j, t in enumerate(["Qwen", "DeepSeek", "GLM", "Kimi"]):
    x = [274, 497, 792, 1005][j]
    dot(x, 695, 9, palette[j])
    text(x + 24, 706, t, 30)
save("team")
for k in range(10):
    start(150, 144)
    for j in range(6):
        a = j * m.pi / 3
        x = 75 + 54 * m.cos(a)
        y = 66 + 49 * m.sin(a)
        col = palette[(6 * k + j) % 4]
        line(75, 66, x, y, "50576E", 1.9)
        glow(x, y, 27, col, 0.49)
        dot(x, y, 10, col)
        dot(x - 2, y - 2, 2, white, 0.84)
    dot(75, 66, 21, "272D41")
    text(75, 72, "Q" + list(F["audit"])[k], 17, white, "b", 0.5)
    save("cluster" + str(k))
start(381, 232)
text(190, 123, str(len(D["models"])), 119, lime, "b", 0.5)
text(190, 170, "agents", 34, white, "b", 0.5)
for j, n in enumerate(["Search", "Skeptic", "Tester", "Archive"]):
    avatar(115 + j * 50, 206, n, [iris, gold, blue, mint][j], 18)
save("counter")
stamp("Period search", "BOX-FITTING SEARCH")
mid(216, f"{F['training']:,} brightness readings", 55)
trace(133, 278, 1144, 249, F["fastCurve"], iris, (-210, 60))
mid(608, f"First planet: one dip every {F['inner']['period'] * 24:.1f} hours.", 44)
mid(680, "Folded light curve   /   Kepler-10 b", 26, soft, "r")
save("fast")
start(1210, 356)
panel(1, 1, 1208, 354, iris)
avatar(66, 53, "Search", iris, 29)
text(115, 62, "Search", 32, iris)
tag(1151, 61, "→   SHARED FEED", soft, 1, 23)
text(46, 138, D["decision"]["post"]["text"], 42, white, "b", 0, 1115)
trace(47, 181, 1115, 138, F["curve"], iris, (-310, 105))
save("finding")
stamp("Swarm feed", "RELEVANCE   /   TYPESAFE JEV")
mid(688, "Who needs this result?", 46)
save("ask")
start(1410, 780)
mark(86, 65, 21)
text(127, 76, "Swarm feed", 32)
text(1334, 76, "TypeSafe Jev   /   Match by assignment", 29, soft, "r", 1)
line(74, 113, 1336, 113, stroke)
save("head")
for on in range(2):
    start(430, 400)
    text(215, 42, "63 possible recipients", 28, white, "b", 0.5)
    for i in range(63):
        x = 47 + 42 * (i % 9)
        y = 95 + 44 * (i // 9)
        col = gold if i == 17 else blue if i == 53 else ("444A5A" if on else palette[i % 4])
        hit = i in [17, 53]
        r = 14 if on and hit else 8
        if hit and on:
            glow(x, y, 44, col, 0.8)
        dot(x, y, r, col, 0.96 if on else 0.81)
        if hit and on:
            dot(x, y, 5, white)
    save("grid" + str(on))
start(402, 218)
panel(1, 1, 400, 216, iris)
avatar(51, 50, "Search", iris, 26)
text(93, 61, "Search", 32, iris)
text(30, 125, "A dip repeats every", 35, white)
text(30, 177, "22.65 days.", 42, white)
save("excerpt")
for i, (role, why, model) in enumerate(
    [("Skeptic", "Challenge the period", "Kimi"), ("Tester", "Compare the dips", "Qwen")]
):
    col = colors[role]
    start(383, 148)
    panel(1, 1, 381, 146, col)
    avatar(46, 49, role, col, 25)
    text(89, 61, role, 34, col)
    tag(353, 56, model, soft, 1, 22)
    text(28, 117, why, 31, white, "r", 0, 326)
    save("inbox" + str(i))
start(1290, 126)
text(645, 53, "Only 2 of 63 get the message.", 49, lime, "b", 0.5)
text(645, 104, "Skipped: 60 data checks and the archive specialist.", 30, soft, "r", 0.5)
save("delivered")
stamp("Direct replies", "")
save("thread")
# The active edge follows the sender and recipient of each actual direct reply.
order = ["Search", "Skeptic", "Tester", "Orchestrator"]
for j, (src, dst) in enumerate(
    [("Skeptic", "Tester"), ("Tester", "Search"), ("Search", "Skeptic"), ("Skeptic", "Orchestrator")]
):
    start(945, 104)
    for i, n in enumerate(order):
        x = 94 + 233 * i
        col = colors[n] if n in [src, dst] else "6F7588"
        dot(x, 37, 10, col)
        text(x, 87, n, 24, col, "b", 0.5)
        if i < 3:
            line(x + 17, 37, x + 216, 37, "424858", 2)
    x0 = 94 + 233 * order.index(src)
    x1 = 94 + 233 * order.index(dst)
    co = colors[src]
    direction = 1 if x0 < x1 else -1
    y = 37 if abs(x1 - x0) < 250 else 11
    if y == 11:
        line(x0, 28, x0, 11, co, 2)
    line(x0 if y == 11 else x0 + direction * 16, y, x1 if y == 11 else x1 - 16 * direction, y, co, 2.5)
    if y == 11:
        line(x1, 11, x1, 24, co, 2.5)
        for sign in [-1, 1]:
            line(x1 + sign * 6, 18, x1, 25, co, 2.5)
    else:
        for sign in [-1, 1]:
            line(x1 - 25 * direction, 37 + sign * 8, x1 - 16 * direction, 37, co, 2.5)
    save("edge" + str(j))
message("skeptic", "Skeptic", "Tester", V["Skeptic"])
message("tester", "Tester", "Search", V["Tester"])
message("search", "Search", "Skeptic", V["Search"])
message("challenge", "Skeptic", "Orchestrator", V["Challenge"])
for j in range(2):
    start(563, 248)
    col = [blue, gold][j]
    panel(2, 2, 559, 244)
    text(28, 52, ["Odd events", "Even events"][j], 30, col)
    text(526, 52, ["DIP", "FLAT"][j], 23, white, "m", 1)
    trace(29, 85, 505, 126, A["profiles"][j], col, (-565, 140))
    save("split" + str(j))
start(1180, 120)
panel(1, 1, 1178, 118)
text(34, 46, "Tester   /   22.65-day prediction", 26, blue)
for j in range(10):
    x = 70 + 115 * j
    line(x - 32, 76, x + 32, 76, "555C72", 1)
    dot(x, 76, 8, blue if not j % 2 else muted)
    line(x, 76, x, 104 if not j % 2 else 76, blue, 6)
save("ticks")
label("missing", "Every other dip is missing.", gold)
stamp("Orchestrator", "PLAN UPDATED")
mid(212, "Two new specialists join.", 51)
for j, (worker, job) in enumerate(
    [("Builder", "12× finer frequency grid"), ("Verifier", "Check later observations")]
):
    x = 125 + 594 * j
    col = colors[worker]
    panel(x, 293, 562, 171)
    avatar(x + 54, 346, worker, col, 26)
    text(x + 105, 357, worker, 34, col)
    text(x + 35, 422, job, 33, white, "r")
save("plan")
label("refined", f"Best fit: {D['refined']['period']:.3f} days", lime, 61)
stamp("Verifier", "LATER DATA   /   Q13–15 + Q17")
mid(222, "Did the star dim on schedule?", 52)
for j in range(max(D["slots"]) + 1):
    x = 169 + j * 134
    line(x, 311, x, 539, "494E60", 1.4)
    day = T["events"][0][0] + j * D["refined"]["period"]
    tag(x, 576, str(round(day)), soft, 0.5, 22)
    dot(x, 322, 5, soft)
    if j not in D["slots"]:
        tag(x, 438, "GAP", gold, 0.5, 24)
mid(631, "Predicted transits   /   Kepler mission days (BKJD)", 24, soft, "r")
save("verify")
for j, row in enumerate(T["events"]):
    start(140, 253)
    dep = row[1] * 0.365
    box(53, 18, 34, dep, mint, 14)
    glow(70, 17 + dep, 36, mint, 0.6)
    dot(70, 18 + dep, 6, white)
    save("hit" + str(j))
label("seven", f"{len(T['events'])} covered. {len(T['events'])} dips. 2 gaps in the data.", lime, 43)
start()
text(94, 177, "NASA catalog match", 32, soft)
text(87, 306, "Kepler-10 c", 94)
text(91, 429, "45.29 days", 91, lime)
text(94, 496, "Recovered orbital period", 33, white, "r")
text(94, 653, "Known planet   ·   Research replay", 26, soft, "r")
save("answer")
start()
mark(312, 248, 56)
text(405, 281, "Boundless Swarm", 87, white, "b", 0, 783)
mid(412, "Scale the team. Keep the signal.", 60)
mid(541, "/swarm <goal>", 45, lime, "m")
mid(651, "Oh My Pi    +    Tern", 30, soft)
save("end")
