"""Builds the PDF fixtures for scripts/pdf-text.test.mjs.

  python3 scripts/fixtures/pdf/make-fixtures.py [path/to/gao-22-105212.pdf]

- multipage.pdf   3 pages of text; the confirming value is on page 3 only
- scanned.pdf     2 pages, each only an image (no text layer)
- mixed.pdf       page 1 text, page 2 image only, page 3 text
- encrypted.pdf   multipage.pdf with a user password (AES-128)
- gao-jwst-pages.pdf  pages 107, 138, 139 of GAO-22-105212 (US government work, public domain),
                  https://www.gao.gov/assets/gao-22-105212.pdf; only rebuilt when that file is given
"""
import os
import sys
import zlib

from pypdf import PdfReader, PdfWriter

HERE = os.path.dirname(os.path.abspath(__file__))


def esc(text):
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def build_pdf(pages):
    """pages: list of ("text", [lines]) or ("image", None). Returns PDF bytes."""
    objects = []  # index i -> bytes of object i+1

    def add(body):
        objects.append(body)
        return len(objects)

    font = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    # 64x64 grey noise-ish image, as a scanned page stand-in
    raw = bytes(((x * 7 + y * 13) % 256) for y in range(64) for x in range(64))
    data = zlib.compress(raw)
    image = add(b"<< /Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length %d >>\nstream\n" % len(data) + data + b"\nendstream")
    pages_id = len(objects) + 1
    objects.append(None)  # placeholder for Pages
    kids = []
    for kind, lines in pages:
        if kind == "text":
            ops = ["BT", "/F1 11 Tf", "14 TL", "72 740 Td"]
            for line in lines:
                ops.append("(%s) Tj T*" % esc(line))
            ops.append("ET")
            content = "\n".join(ops).encode("latin-1")
            resources = b"<< /Font << /F1 %d 0 R >> >>" % font
        else:
            content = b"q 468 0 0 648 72 72 cm /Im1 Do Q"
            resources = b"<< /XObject << /Im1 %d 0 R >> >>" % image
        stream = add(b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream")
        page = add(b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 612 792] /Resources " % pages_id + resources + b" /Contents %d 0 R >>" % stream)
        kids.append(page)
    objects[pages_id - 1] = b"<< /Type /Pages /Kids [" + b" ".join(b"%d 0 R" % k for k in kids) + b"] /Count %d >>" % len(kids)
    catalog = add(b"<< /Type /Catalog /Pages %d 0 R >>" % pages_id)

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for i, body in enumerate(objects):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % (i + 1) + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    for off in offsets:
        out += b"%010d 00000 n \n" % off
    out += b"trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, catalog, xref)
    return bytes(out)


MULTIPAGE = [
    ("text", [
        "Assessments of Major Space Projects (test fixture)",
        "Page 1 of 3. Overview of the program and its history.",
        "This page names the James Webb Space Telescope but states no cost.",
    ]),
    ("text", [
        "Page 2 of 3. Schedule.",
        "The observatory launched on 25 December 2021 aboard an Ariane 5.",
    ]),
    ("text", [
        "Page 3 of 3. Cost table (dollars in millions)",
        "Project      Baseline date      Latest life-cycle cost",
        "JWST         June 2018          9,867.7",
        "The total development cost of the James Webb Space Telescope was",
        "$8.8 billion according to the 2018 replan.",
    ]),
]


def write(name, data):
    with open(os.path.join(HERE, name), "wb") as fh:
        fh.write(data)
    print(name, len(data), "bytes")


def main():
    multipage = build_pdf(MULTIPAGE)
    write("multipage.pdf", multipage)
    write("scanned.pdf", build_pdf([("image", None), ("image", None)]))
    write("mixed.pdf", build_pdf([MULTIPAGE[0], ("image", None), MULTIPAGE[2]]))

    import io
    reader = PdfReader(io.BytesIO(multipage))
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.encrypt(user_password="fixture-user-pw", owner_password="fixture-owner-pw", algorithm="AES-128")
    buf = io.BytesIO()
    writer.write(buf)
    write("encrypted.pdf", buf.getvalue())

    if len(sys.argv) > 1:
        gao = PdfReader(sys.argv[1])
        writer = PdfWriter()
        for number in (107, 138, 139):
            writer.add_page(gao.pages[number - 1])
        writer.remove_images()
        writer.compress_identical_objects(remove_duplicates=True, remove_unreferenced=True)
        for page in writer.pages:
            page.compress_content_streams()
        buf = io.BytesIO()
        writer.write(buf)
        write("gao-jwst-pages.pdf", buf.getvalue())


if __name__ == "__main__":
    main()
