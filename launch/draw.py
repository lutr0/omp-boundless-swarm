import cairo as ca, math as m, json, random

D = json.load(open("film.json"))
W, H = 1410, 780
white = "F6F7F5"
black = "0C0D10"
muted = "A8ACB6"
linecol = "31353E"
dark = "191C22"
lime = "CCFA68"
red = "FF7466"
blue = "66D7FF"
iris = "BC9BFF"
mint = "66E6B0"
gold = "FFB664"
palette = [blue, iris, mint, gold]


def rgb(col):
    return tuple(int(col[n : n + 2], 16) / 255 for n in (0, 2, 4))


def ink(col, a=1):
    c.set_source_rgba(*rgb(col), a)


def start(w=W, h=H):
    global c, s
    s = ca.ImageSurface(ca.FORMAT_ARGB32, 2 * w, 2 * h)
    c = ca.Context(s)
    c.scale(2, 2)


def save(n):
    s.write_to_png("art/" + n + ".png")


def box(x, y, w, h, col, r=0, edge=None, a=1):
    c.new_path()
    if r:
        for xx, yy, i in [
            (x + w - r, y + r, -1),
            (x + w - r, y + h - r, 0),
            (x + r, y + h - r, 1),
            (x + r, y + r, 2),
        ]:
            c.arc(xx, yy, r, i * m.pi / 2, (i + 1) * m.pi / 2)
        c.close_path()
    else:
        c.rectangle(x, y, w, h)
    ink(col, a)
    c.fill_preserve()
    if edge:
        ink(edge)
        c.set_line_width(1.3)
        c.stroke()
    else:
        c.new_path()


def line(x, y, u, v, col=linecol, w=1, a=1):
    ink(col, a)
    c.set_line_width(w)
    c.move_to(x, y)
    c.line_to(u, v)
    c.stroke()


def dot(x, y, r, col, a=1):
    ink(col, a)
    c.arc(x, y, r, 0, m.tau)
    c.fill()


def glow(x, y, r, col, a):
    g = ca.RadialGradient(x, y, 0, x, y, r)
    g.add_color_stop_rgba(0, *rgb(col), a)
    g.add_color_stop_rgba(0.4, *rgb(col), a * 0.27)
    g.add_color_stop_rgba(1, *rgb(col), 0)
    c.set_source(g)
    c.paint()


def text(x, y, t, sz=32, col=white, face="b", align=0, limit=None):
    c.select_font_face("Adwaita Mono" if face == "m" else "Adwaita Sans", 0, int(face == "b"))
    c.set_font_size(sz)
    e = c.text_extents(t)
    if limit and e.width > limit:
        c.set_font_size(sz * limit / e.width)
        e = c.text_extents(t)
    ink(col)
    c.move_to(x - e.x_advance * align, y)
    c.show_text(t)
    return x + e.x_advance


def mid(y, t, sz=32, col=white, face="b", limit=1270):
    text(705, y, t, sz, col, face, 0.5, limit)


def mark(x, y, r):
    for j in range(6):
        t = m.tau * j / 6 - 0.25
        co = palette[j % 4]
        u = x + r * m.cos(t)
        v = y + r * m.sin(t)
        dot(u, v, 0.19 * r, co)
        line(u, v, x + 0.36 * r * m.cos(t + 0.68), y + 0.36 * r * m.sin(t + 0.68), co, 0.122 * r)
    dot(x, y, r * 0.14, white)
