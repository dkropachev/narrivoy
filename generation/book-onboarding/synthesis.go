package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"math/rand"
)

const renderRate = 24000

type soundLayer struct {
	Wave       string  `json:"wave"`
	StartMs    int     `json:"startMs"`
	DurationMs int     `json:"durationMs"`
	Gain       float64 `json:"gain"`
	Hz         float64 `json:"hz"`
	EndHz      float64 `json:"endHz"`
	LowHz      float64 `json:"lowHz"`
	HighHz     float64 `json:"highHz"`
	AttackMs   int     `json:"attackMs"`
	ReleaseMs  int     `json:"releaseMs"`
	PulseHz    float64 `json:"pulseHz"`
	PulseDepth float64 `json:"pulseDepth"`
}

type soundRecipe struct {
	Seed       int64        `json:"seed"`
	DurationMs int          `json:"durationMs"`
	Layers     []soundLayer `json:"layers"`
}

type musicNote struct {
	Instrument string  `json:"instrument"`
	MIDI       int     `json:"midi"`
	StartMs    int     `json:"startMs"`
	DurationMs int     `json:"durationMs"`
	Gain       float64 `json:"gain"`
}

type musicScore struct {
	DurationMs int         `json:"durationMs"`
	Notes      []musicNote `json:"notes"`
}

func seconds(ms int) string { return fmt.Sprintf("%.3f", float64(ms)/1000) }
func samples(ms int) int    { return ms * (renderRate / 1000) }

func validEvent(start, duration, total int, gain float64) bool {
	return start >= 0 && start < total && duration >= 10 && duration <= total-start && gain > 0 && gain <= 1
}

func envelope(i, count, attack, release int) float64 {
	up := float64(i) / float64(max(1, attack))
	down := float64(count-1-i) / float64(max(1, release))
	level := min(1.0, min(up, down))
	return 0.5 - 0.5*math.Cos(math.Pi*level)
}

func renderSound(ctx context.Context, path string, recipe soundRecipe) error {
	if recipe.DurationMs < 50 || recipe.DurationMs > 30_000 || len(recipe.Layers) < 1 || len(recipe.Layers) > 24 {
		return fmt.Errorf("recipe requires up to 24 layers and 50–30000 ms duration")
	}
	out := make([]float64, samples(recipe.DurationMs))
	rng := rand.New(rand.NewSource(recipe.Seed))
	for _, layer := range recipe.Layers {
		if !validEvent(layer.StartMs, layer.DurationMs, recipe.DurationMs, layer.Gain) || layer.AttackMs < 0 || layer.ReleaseMs < 0 ||
			layer.AttackMs+layer.ReleaseMs > layer.DurationMs || layer.PulseHz < 0 || layer.PulseHz > 40 || layer.PulseDepth < 0 || layer.PulseDepth > 1 {
			return fmt.Errorf("sound layer has invalid times, gain or modulation")
		}
		if layer.Wave == "noise" {
			if layer.LowHz < 10 || layer.HighHz <= layer.LowHz || layer.HighHz > 10_000 {
				return fmt.Errorf("noise layer requires a band between 10 and 10000 Hz")
			}
		} else if (layer.Wave != "sine" && layer.Wave != "triangle") ||
			layer.Hz < 10 || layer.Hz > 8000 || layer.EndHz < 10 || layer.EndHz > 8000 {
			return fmt.Errorf("invalid oscillator or frequency")
		}
		start, count := samples(layer.StartMs), samples(layer.DurationMs)
		var lo, hi, phase float64
		loCoeff := 1 - math.Exp(-2*math.Pi*layer.LowHz/renderRate)
		hiCoeff := 1 - math.Exp(-2*math.Pi*layer.HighHz/renderRate)
		for i := range count {
			var signal float64
			if layer.Wave == "noise" {
				hi += hiCoeff * (2*rng.Float64() - 1 - hi)
				lo += loCoeff * (hi - lo)
				signal = hi - lo
			} else {
				hz := layer.Hz + (layer.EndHz-layer.Hz)*float64(i)/float64(count)
				phase += 2 * math.Pi * hz / renderRate
				signal = math.Sin(phase)
				if layer.Wave == "triangle" {
					signal = 2 * math.Asin(signal) / math.Pi
				}
			}
			pulse := 1 - layer.PulseDepth*(1-math.Cos(2*math.Pi*layer.PulseHz*float64(i)/renderRate))/2
			out[start+i] += layer.Gain * signal * pulse * envelope(i, count, samples(layer.AttackMs), samples(layer.ReleaseMs))
		}
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	return synthWAV(path, out)
}

func renderMusic(ctx context.Context, path string, score musicScore) error {
	if score.DurationMs < 100 || score.DurationMs > 30_000 || len(score.Notes) < 1 || len(score.Notes) > 256 {
		return fmt.Errorf("score requires up to 256 instrumental notes and 100–30000 ms duration")
	}
	out := make([]float64, samples(score.DurationMs))
	for _, note := range score.Notes {
		if !validEvent(note.StartMs, note.DurationMs, score.DurationMs, note.Gain) || note.MIDI < 28 || note.MIDI > 100 {
			return fmt.Errorf("invalid score note pitch, timing or gain")
		}
		hz := 440 * math.Pow(2, float64(note.MIDI-69)/12)
		start, count := samples(note.StartMs), samples(note.DurationMs)
		attack := map[string]int{"piano": 8, "bell": 6, "strings": 140, "pad": 220}[note.Instrument]
		if attack == 0 {
			return fmt.Errorf("unknown instrument %q", note.Instrument)
		}
		for i := range count {
			t := float64(i) / renderRate
			phase := 2 * math.Pi * hz * t
			var tone float64
			switch note.Instrument {
			case "piano":
				tone = (math.Sin(phase) + .22*math.Sin(phase*2) + .06*math.Sin(phase*3)) * math.Exp(-2*t)
			case "bell":
				tone = (math.Sin(phase) + .22*math.Sin(phase*2.76)*math.Exp(-3*t)) * math.Exp(-1.7*t)
			case "strings":
				tone = .7*math.Sin(phase) + .22*math.Sin(phase*2) + .13*math.Sin(phase*3)
			case "pad":
				tone = .55*math.Sin(phase) + .35*math.Sin(phase*1.003) + .1*math.Sin(phase*2)
			}
			out[start+i] += note.Gain * tone * envelope(i, count, min(count/3, samples(attack)), min(count/3, samples(240)))
		}
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	return synthWAV(path, out)
}

func synthWAV(path string, signal []float64) error {
	peak, sum := 0.0, 0.0
	for _, value := range signal {
		peak = max(peak, math.Abs(value))
		sum += value * value
	}
	rms := math.Sqrt(sum / float64(len(signal)))
	if rms < .00001 || !isFinite(peak) {
		return fmt.Errorf("synthesis is silent or contains invalid samples")
	}
	// Faro's procedural assets use RMS normalization with peak headroom.
	gain := min(.15/rms, .85/peak)
	return atomicFile(path, func(w io.Writer) error {
		data := make([]byte, 44+2*len(signal))
		copy(data[0:4], "RIFF")
		binary.LittleEndian.PutUint32(data[4:8], uint32(len(data)-8))
		copy(data[8:16], "WAVEfmt ")
		binary.LittleEndian.PutUint32(data[16:20], 16)
		binary.LittleEndian.PutUint16(data[20:22], 1)
		binary.LittleEndian.PutUint16(data[22:24], 1)
		binary.LittleEndian.PutUint32(data[24:28], renderRate)
		binary.LittleEndian.PutUint32(data[28:32], renderRate*2)
		binary.LittleEndian.PutUint16(data[32:34], 2)
		binary.LittleEndian.PutUint16(data[34:36], 16)
		copy(data[36:40], "data")
		binary.LittleEndian.PutUint32(data[40:44], uint32(len(data)-44))
		for i, sample := range signal {
			binary.LittleEndian.PutUint16(data[44+2*i:], uint16(int16(math.Round(gain*sample*32767))))
		}
		_, err := w.Write(data)
		return err
	})
}

func isFinite(number float64) bool { return !math.IsNaN(number) && !math.IsInf(number, 0) }
