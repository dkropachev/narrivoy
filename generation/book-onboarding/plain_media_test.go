package main

import (
	"bytes"
	"context"
	"image/png"
	"path/filepath"
	"strconv"
	"testing"
)

func TestAudioPlotUsesBoundedRenderedExcerpt(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.wav")
	recipe := soundRecipe{DurationMs: 500, Layers: []soundLayer{
		{Wave: "sine", StartMs: 150, DurationMs: 300, Gain: .4, Hz: 440, EndHz: 880, AttackMs: 20, ReleaseMs: 20},
	}}
	if err := renderSound(ctx, path, recipe); err != nil {
		t.Fatal(err)
	}
	data, peakDB, err := audioPlot(ctx, audioSample{path, "Silence", 0, 100})
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || img.Width != 960 || img.Height != 510 {
		t.Fatalf("waveform and spectrogram did not form a valid PNG: %+v: %v", img, err)
	}
	if peakDB != "-Inf" {
		t.Fatalf("silent excerpt peak was %s dBFS", peakDB)
	}
	_, peakDB, err = audioPlot(ctx, audioSample{path, "Glissando", 200, 200})
	if err != nil {
		t.Fatal(err)
	}
	if level, err := strconv.ParseFloat(peakDB, 64); err != nil || level < -30 || level > 0 {
		t.Fatalf("unexpected excerpt peak %s dBFS", peakDB)
	}
}
