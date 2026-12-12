package main

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func fixtureFile(t *testing.T, name string, data []byte) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func pdfFixture(pages [][]string, image bool) []byte {
	var doc bytes.Buffer
	doc.WriteString("%PDF-1.4\n")
	var objects []string
	pagesKids := ""
	for i := range pages {
		pagesKids += fmt.Sprintf("%d 0 R ", 4+2*i)
	}
	objects = append(objects, "<< /Type /Catalog /Pages 2 0 R >>", fmt.Sprintf("<< /Type /Pages /Count %d /Kids [%s] >>", len(pages), pagesKids),
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
	for i, lines := range pages {
		objects = append(objects, fmt.Sprintf("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R >> >> /Contents %d 0 R >>", 5+2*i))
		var stream strings.Builder
		for j, line := range lines {
			fmt.Fprintf(&stream, "BT /F1 12 Tf 10 %d Td (%s) Tj ET\n", 150-20*j, line)
		}
		if image {
			stream.WriteString("q 180 0 0 180 10 10 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x80\nEI Q\n")
		}
		objects = append(objects, fmt.Sprintf("<< /Length %d >>\nstream\n%sendstream", stream.Len(), stream.String()))
	}
	offsets := []int{}
	for i, object := range objects {
		offsets = append(offsets, doc.Len())
		fmt.Fprintf(&doc, "%d 0 obj\n%s\nendobj\n", i+1, object)
	}
	start := doc.Len()
	fmt.Fprintf(&doc, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for _, offset := range offsets {
		fmt.Fprintf(&doc, "%010d 00000 n \n", offset)
	}
	fmt.Fprintf(&doc, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, start)
	return doc.Bytes()
}

func TestExtractSupportedFormats(t *testing.T) {
	ctx := context.Background()
	fixtures := []struct {
		Path      string
		Wants     []string
		Locations []string
	}{
		{fixtureFile(t, "utf8.txt", []byte("Привет, été.")), []string{"Привет, été."}, []string{"utf8.txt"}},
		{fixtureFile(t, "book.md", []byte("# The cliff\n\n**A [quiet](https://example.org/path) day.**")), []string{"The cliff", "A quiet day."}, []string{"book.md"}},
		{fixtureFile(t, "book.pdf", pdfFixture([][]string{{"First page"}, {}, {"Third page"}}, false)), []string{"First page", "Third page"}, []string{"page 1", "page 2", "page 3"}},
	}
	var data bytes.Buffer
	book := zip.NewWriter(&data)
	for _, part := range [][2]string{
		{"META-INF/container.xml", `<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>`},
		{"OPS/book.opf", `<package><manifest><item id="a" href="chapter%20a.xhtml" media-type="application/xhtml+xml"/><item id="z" href="chapter-z.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="z"/><itemref idref="a"/></spine></package>`},
		{"OPS/chapter a.xhtml", `<html><body><h1>Second</h1><p>Read <em>this</em> now.</p></body></html>`},
		{"OPS/chapter-z.xhtml", `<html><head><title>Hidden title</title></head><body><h1>First</h1><p>One.</p></body></html>`},
	} {
		w, err := book.Create(part[0])
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fmt.Fprint(w, part[1]); err != nil {
			t.Fatal(err)
		}
	}
	if err := book.Close(); err != nil {
		t.Fatal(err)
	}
	fixtures = append(fixtures, struct {
		Path      string
		Wants     []string
		Locations []string
	}{
		fixtureFile(t, "book.epub", data.Bytes()), []string{"First", "Second", "Read this now."}, []string{"OPS/chapter-z.xhtml", "OPS/chapter a.xhtml"},
	})
	for _, fixture := range fixtures {
		t.Run(filepath.Ext(fixture.Path), func(t *testing.T) {
			doc, err := extract(ctx, fixture.Path)
			if err != nil {
				t.Fatal(err)
			}
			last := -1
			for _, part := range fixture.Wants {
				at := strings.Index(doc.Text, part)
				if at <= last {
					t.Fatalf("%q is missing or out of order in %q", part, doc.Text)
				}
				last = at
			}
			if len(doc.Parts) != len(fixture.Locations) {
				t.Fatalf("unexpected provenance %+v", doc.Parts)
			}
			for i, location := range fixture.Locations {
				if doc.Parts[i].Location != location {
					t.Fatalf("unexpected part %+v", doc.Parts[i])
				}
			}
		})
	}
	scan := fixtureFile(t, "scan.pdf", pdfFixture([][]string{{}}, true))
	if _, err := extract(ctx, scan); err == nil || !strings.Contains(err.Error(), "OCR") {
		t.Fatalf("expected explicit OCR error, got %v", err)
	}
	mixed := fixtureFile(t, "mixed.pdf", pdfFixture([][]string{{"Selectable text"}, {}}, true))
	if _, err := extract(ctx, mixed); err == nil || !strings.Contains(err.Error(), "page 2") {
		t.Fatalf("expected page 2 OCR error, got %v", err)
	}
	badUTF8 := fixtureFile(t, "invalid.md", []byte{0xff})
	if _, err := extract(ctx, badUTF8); err == nil || !strings.Contains(err.Error(), "UTF-8") {
		t.Fatalf("expected UTF-8 error, got %v", err)
	}
}

func TestUTF8ChunkLimit(t *testing.T) {
	text := strings.Repeat("a", 59999) + "🐈" + strings.Repeat("雪", 29000)
	chunks := splitSpans(text, 0, chunkLimit)
	if len(chunks) != 3 || chunks[0].End != 59999 {
		t.Fatalf("wrong boundaries: %+v", chunks)
	}
	var joined strings.Builder
	for _, s := range chunks {
		piece := text[s.Start:s.End]
		if len(piece) > 60000 || !utf8.ValidString(piece) {
			t.Fatalf("invalid chunk %+v", s)
		}
		joined.WriteString(piece)
	}
	if joined.String() != text {
		t.Fatal("chunking changed the source")
	}
}
