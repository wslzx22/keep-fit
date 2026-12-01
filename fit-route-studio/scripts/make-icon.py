"""Generate the app icon (PNG + multi-size ICO) with Pillow."""

from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "assets"
OUT.mkdir(exist_ok=True)

SIZE = 1024
img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# Rounded dark background
d.rounded_rectangle((32, 32, SIZE - 32, SIZE - 32), radius=210, fill=(15, 23, 42, 255))
d.rounded_rectangle((32, 32, SIZE - 32, SIZE - 32), radius=210, outline=(30, 41, 59, 255), width=10)

# Route polyline
points = [(240, 700), (410, 470), (570, 590), (760, 300)]
width = 76
d.line(points, fill=(52, 211, 153, 255), width=width, joint="curve")
for point in points:
    d.ellipse((point[0] - width // 2, point[1] - width // 2, point[0] + width // 2, point[1] + width // 2),
              fill=(52, 211, 153, 255))

# Start / end markers
d.ellipse((240 - 52, 700 - 52, 240 + 52, 700 + 52), fill=(255, 255, 255, 255))
d.ellipse((240 - 26, 700 - 26, 240 + 26, 700 + 26), fill=(15, 23, 42, 255))
d.ellipse((760 - 52, 300 - 52, 760 + 52, 300 + 52), fill=(250, 204, 21, 255))

img = img.resize((256, 256), Image.LANCZOS)
img.save(OUT / "app.png")
img.save(
    OUT / "app.ico",
    sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
)
print("wrote", OUT / "app.png", OUT / "app.ico", (OUT / "app.ico").stat().st_size, "bytes")
