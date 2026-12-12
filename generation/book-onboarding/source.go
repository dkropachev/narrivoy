package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/yuin/goldmark"
	"golang.org/x/net/html"
)

const chunkLimit = 60_000

type span struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

type sourcePart struct {
	span
	Location string `json:"location"`
}

type sourceDocument struct {
	Text  string       `json:"text"`
	Parts []sourcePart `json:"parts"`
}

func extract(ctx context.Context, file string) (sourceDocument, error) {
	var doc sourceDocument
	add := func(location, content string) {
		if len(doc.Parts) > 0 {
			doc.Text += "\n\n"
		}
		start := len(doc.Text)
		doc.Text += content
		doc.Parts = append(doc.Parts, sourcePart{span{start, len(doc.Text)}, location})
	}
	switch strings.ToLower(filepath.Ext(file)) {
	case ".txt", ".md", ".markdown":
		data, err := os.ReadFile(file)
		if err != nil {
			return doc, err
		}
		if !utf8.Valid(data) || bytes.ContainsRune(data, 0) {
			return doc, fmt.Errorf("manuscript is not valid UTF-8 text")
		}
		if !strings.EqualFold(filepath.Ext(file), ".txt") {
			var rendered bytes.Buffer
			if err := goldmark.Convert(data, &rendered); err != nil {
				return doc, err
			}
			root, err := html.Parse(&rendered)
			if err != nil {
				return doc, err
			}
			data = []byte(htmlText(root))
		}
		add(filepath.Base(file), string(data))
	case ".epub":
		if err := extractEPUB(file, add); err != nil {
			return doc, err
		}
	case ".pdf":
		if err := extractPDF(ctx, file, add); err != nil {
			return doc, err
		}
	default:
		return doc, fmt.Errorf("unsupported input extension %q", filepath.Ext(file))
	}
	if !utf8.ValidString(doc.Text) || strings.ContainsRune(doc.Text, 0) {
		return doc, fmt.Errorf("extraction did not produce valid UTF-8 text")
	}
	if strings.TrimSpace(doc.Text) == "" {
		return doc, fmt.Errorf("no readable text extracted")
	}
	return doc, nil
}

func extractPDF(ctx context.Context, file string, add func(string, string)) error {
	data, err := command(ctx, "pdftotext", "-enc", "UTF-8", "-layout", file, "-")
	if err != nil {
		return err
	}
	pages := strings.Split(strings.TrimSuffix(string(data), "\f"), "\f")
	// Poppler also emits empty pages for scans. Detect image-bearing pages with
	// no text without requiring OCR for deliberately blank pages.
	hasText := false
	var imagePages map[string]bool
	for _, page := range pages {
		hasText = hasText || strings.TrimSpace(page) != ""
		if strings.TrimSpace(page) == "" && imagePages == nil {
			images, err := command(ctx, "pdfimages", "-list", file)
			if err != nil {
				return err
			}
			imagePages = map[string]bool{}
			for _, line := range strings.Split(string(images), "\n") {
				if fields := strings.Fields(line); len(fields) > 2 && fields[2] == "image" {
					imagePages[fields[0]] = true
				}
			}
		}
	}
	if !hasText {
		return fmt.Errorf("PDF has no text layer; apply OCR and supply a searchable PDF")
	}
	for i, page := range pages {
		number := fmt.Sprint(i + 1)
		if strings.TrimSpace(page) == "" && imagePages[number] {
			return fmt.Errorf("PDF page %s contains images but no text; check it for missing text or apply OCR", number)
		}
		add("page "+number, page)
	}
	return nil
}

func extractEPUB(file string, add func(string, string)) error {
	book, err := zip.OpenReader(file)
	if err != nil {
		return err
	}
	defer book.Close()
	members := map[string]*zip.File{}
	for _, member := range book.File {
		members[member.Name] = member
	}
	read := func(name string) ([]byte, error) {
		file := members[name]
		if file == nil || file.UncompressedSize64 > 32<<20 {
			return nil, fmt.Errorf("missing or oversized EPUB member %q", name)
		}
		r, err := file.Open()
		if err != nil {
			return nil, err
		}
		defer r.Close()
		data, err := io.ReadAll(io.LimitReader(r, 32<<20+1))
		if err == nil && (len(data) > 32<<20 || !utf8.Valid(data)) {
			err = fmt.Errorf("oversized or invalid UTF-8 EPUB member %q", name)
		}
		return data, err
	}
	decode := func(name string, target any) error {
		data, err := read(name)
		if err != nil {
			return err
		}
		if err := xml.Unmarshal(data, target); err != nil {
			return fmt.Errorf("EPUB %s: %w", name, err)
		}
		return nil
	}
	var container struct {
		Roots []struct {
			Path string `xml:"full-path,attr"`
		} `xml:"rootfiles>rootfile"`
	}
	if err := decode("META-INF/container.xml", &container); err != nil {
		return err
	}
	if len(container.Roots) == 0 || container.Roots[0].Path == "" {
		return fmt.Errorf("EPUB container has no package document")
	}
	packagePath := container.Roots[0].Path
	var pkg struct {
		Items []struct {
			ID   string `xml:"id,attr"`
			Href string `xml:"href,attr"`
			Type string `xml:"media-type,attr"`
		} `xml:"manifest>item"`
		Spine []struct {
			ID string `xml:"idref,attr"`
		} `xml:"spine>itemref"`
	}
	if err := decode(packagePath, &pkg); err != nil {
		return err
	}
	if len(pkg.Spine) == 0 {
		return fmt.Errorf("EPUB spine is empty")
	}
	for _, entry := range pkg.Spine {
		var href, mediaType string
		for _, item := range pkg.Items {
			if item.ID == entry.ID {
				href, mediaType = item.Href, item.Type
				break
			}
		}
		name, err := epubMember(packagePath, href)
		if err != nil {
			return err
		}
		switch mediaType {
		case "image/jpeg", "image/png", "image/svg+xml", "image/gif", "image/webp":
			if _, err := read(name); err != nil {
				return err
			}
			add(name, "")
			continue
		case "application/xhtml+xml", "text/html":
		default:
			return fmt.Errorf("EPUB spine item %q has unsupported media type %q", entry.ID, mediaType)
		}
		data, err := read(name)
		if err != nil {
			return err
		}
		root, err := html.Parse(bytes.NewReader(data))
		if err != nil {
			return fmt.Errorf("EPUB %s: %w", name, err)
		}
		add(name, htmlText(root))
	}
	return nil
}

func epubMember(packagePath, href string) (string, error) {
	target, err := parseRelativeURL(href)
	if err != nil {
		return "", err
	}
	name := path.Join(path.Dir(packagePath), target)
	if name == ".." || strings.HasPrefix(name, "../") {
		return "", fmt.Errorf("EPUB spine reference escapes the archive: %q", href)
	}
	return name, nil
}

func htmlText(root *html.Node) string {
	var result strings.Builder
	var walk func(*html.Node)
	walk = func(node *html.Node) {
		if node.Type == html.TextNode {
			result.WriteString(strings.Join(strings.FieldsFunc(node.Data, unicode.IsSpace), " "))
			if node.Data != "" && unicode.IsSpace(lastRune(node.Data)) {
				result.WriteByte(' ')
			}
			return
		}
		if node.Type == html.ElementNode && (node.Data == "head" || node.Data == "script" || node.Data == "style") {
			return
		}
		block := strings.Contains("|p|div|section|article|li|h1|h2|h3|h4|h5|h6|blockquote|br|pre|hr|dt|dd|tr|", "|"+node.Data+"|")
		if block {
			result.WriteString("\n")
		}
		for child := node.FirstChild; child != nil; child = child.NextSibling {
			if child.Type == html.TextNode && child.Data != "" {
				first, _ := utf8.DecodeRuneInString(child.Data)
				if unicode.IsSpace(first) {
					result.WriteByte(' ')
				}
			}
			walk(child)
		}
		if block {
			result.WriteString("\n")
		}
	}
	walk(root)
	var lines []string
	for _, line := range strings.Split(result.String(), "\n") {
		if line = strings.Join(strings.Fields(line), " "); line != "" {
			lines = append(lines, line)
		}
	}
	return strings.Join(lines, "\n\n")
}

func lastRune(value string) rune {
	r, _ := utf8.DecodeLastRuneInString(value)
	return r
}

// All stored coordinates are half-open offsets into the extracted UTF-8 bytes.
func splitSpans(text string, base, limit int) []span {
	var result []span
	for from := 0; from < len(text); {
		to := min(from+limit, len(text))
		if to < len(text) {
			for !utf8.RuneStart(text[to]) {
				to--
			}
			window := text[max(from, to-limit/4):to]
			if boundary := preferredBreak(window); boundary > 0 {
				to -= len(window) - boundary
			}
		}
		result = append(result, span{base + from, base + to})
		from = to
	}
	return result
}

// Prefer paragraph and sentence breaks near the byte limit. A long run of
// text without either still splits safely at a word or UTF-8 boundary.
func preferredBreak(window string) int {
	if at := strings.LastIndex(window, "\n\n"); at >= 0 {
		return at + 2
	}
	last := 0
	for _, mark := range []string{". ", "! ", "? ", "。", "！", "？", "…"} {
		if at := strings.LastIndex(window, mark); at >= 0 {
			last = max(last, at+len(mark))
		}
	}
	if last > 0 {
		return last
	}
	return strings.LastIndexAny(window, "\n \t") + 1
}
