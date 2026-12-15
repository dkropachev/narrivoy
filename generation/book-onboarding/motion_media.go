package main

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"io"
	"path/filepath"
)

func makeMotionArtwork(ctx context.Context, s *runState, e engine, p providers, story storyPlan, section int, shots []animatedShot) ([]string, error) {
	var paths []string
	for _, shot := range shots {
		if len(shot.Layers) == 0 {
			continue
		}
		reference, err := s.artifact(illustrationPath(story.ID, section, shot.IllustrationID))
		if err != nil {
			return nil, err
		}
		if !shot.UseStillAsBackground {
			plate := "Make one full-frame background plate using the attached approved still as a reference. Match its aspect ratio, framing, colors, style and continuity. Remove only the moving subjects specified here and fill in what was behind them. " + shot.Background
			path, err := makeMotionImage(ctx, s, e, p, story.ID, section, shot.ID, "background", plate, reference, false)
			if err != nil {
				return nil, err
			}
			paths = append(paths, path)
		}
		for _, layer := range shot.Layers {
			prompt := "Use the attached still as a visual reference. Render one isolated sprite, tight around the entire subject, preserving the exact art style and perspective. Use solid pure magenta (#ff00ff) everywhere around the subject. No horizon, shadow or other objects. " + layer.Brief
			path, err := makeMotionImage(ctx, s, e, p, story.ID, section, shot.ID, layer.ID, prompt, reference, true)
			if err != nil {
				return nil, err
			}
			paths = append(paths, path)
		}
	}
	return paths, nil
}

func makeMotionImage(ctx context.Context, s *runState, e engine, p providers, story string, section int, shot, layer, prompt string, reference artifact, cutout bool) (string, error) {
	path := layerPath(story, section, shot, layer)
	key := fmt.Sprintf("%s/media/section-%04d/motion/%s/%s", story, section+1, shot, layer)
	reviewPrompt := "Inspect the first image as a background plate for a layered shot. The second image is the approved reference still. Check that the marked subject was removed, the missing area was cleanly filled, and the framing and static details align. Reject visible artifacts and material continuity or alignment problems. Give specific corrections."
	if cutout {
		reviewPrompt = "Inspect the first image as a moving sprite after chroma keying and cropping, shown over a light paper-colored matte. The second image is the approved reference still. Judge the isolated subject as artwork that will be positioned and moved separately. Check its silhouette, opening pose, art style and perspective against the brief and reference. Reject visible key spill, unwanted scenery and material defects in the supplied sprite. Timing, movement and layer placement are verified separately. Give specific corrections for the supplied image."
	}
	err := e.worker(ctx, func() error {
		_, err := checkpoint(ctx, s, key, []any{prompt, reference, reviewPrompt, s.data.Config.ImageModel, s.data.CodexTransport}, func() (stepResult[string], error) {
			var out stepResult[string]
			fresh := 0
			for attempt := 1; fresh < mediaCandidatesPerRun; attempt++ {
				candidate := fmt.Sprintf("%s/candidate-%d", key, attempt)
				brief := prompt
				if len(out.Findings) > 0 {
					brief += fmt.Sprintf("\nCorrect these defects: %v", out.Findings)
				}
				data, id, err := requestImage(ctx, s, p.media, candidate, brief, []artifact{reference})
				if err != nil {
					return out, err
				}
				var keyingError error
				reviewData := data
				if cutout {
					img, err := chromaCutout(data)
					keyingError = err
					if err == nil {
						var keyed bytes.Buffer
						if err := png.Encode(&keyed, img); err != nil {
							return out, err
						}
						data = keyed.Bytes()
						// Image review may resize to JPEG. Composite explicitly
						// so semi-transparent ink is examined against paper.
						preview := image.NewRGBA(img.Bounds())
						paper := image.NewUniform(color.RGBA{R: 248, G: 239, B: 218, A: 255})
						draw.Draw(preview, preview.Bounds(), paper, image.Point{}, draw.Src)
						draw.Draw(preview, preview.Bounds(), img, img.Bounds().Min, draw.Over)
						var proof bytes.Buffer
						if err := png.Encode(&proof, preview); err != nil {
							return out, err
						}
						reviewData = proof.Bytes()
					}
				}
				review, err := checkpoint(ctx, s, candidate+"/review", []any{brief, reviewPrompt, digest(data)}, func() (stepResult[verdict], error) {
					fresh++
					if keyingError != nil {
						finding := verdict{Findings: []string{keyingError.Error()}}
						return stepResult[verdict]{Value: finding, Findings: finding.Findings}, nil
					}
					return reviewImage(ctx, s, e, reviewPrompt, map[string]string{"brief": brief}, reviewData, []artifact{reference}, id)
				})
				if err != nil {
					return out, err
				}
				out.Findings = review.Findings
				if !review.Approved {
					continue
				}
				out.Value, out.Paths = path, []string{path}
				return out, atomicFile(filepath.Join(s.root, path), func(w io.Writer) error {
					_, err := w.Write(data)
					return err
				})
			}
			return out, fmt.Errorf("review rejected motion artwork %s/%s", shot, layer)
		})
		return err
	})
	return bundlePath(path), err
}

func chromaCutout(data []byte) (image.Image, error) {
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	bounds := img.Bounds()
	out := image.NewNRGBA(bounds)
	foreground := image.Rectangle{}
	clear := 0
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			c := color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA)
			if c.A < 16 || (c.R > 130 && c.B > 130 && int(c.G)+65 < min(int(c.R), int(c.B))) {
				clear++
				continue
			}
			out.SetNRGBA(x, y, c)
			foreground = foreground.Union(image.Rect(x, y, x+1, y+1))
		}
	}
	if foreground.Empty() || clear < bounds.Dx()*bounds.Dy()/20 {
		return nil, fmt.Errorf("sprite needs a visible subject surrounded by removable magenta or transparency")
	}
	// Remove spill only along the keyed silhouette. The same colors can
	// legitimately occur inside the subject. Keep transparent clearance for
	// interpolation at the edge of the cropped sprite.
	trim := foreground.Intersect(bounds.Inset(1))
	for y := trim.Min.Y; y < trim.Max.Y; y++ {
		for x := trim.Min.X; x < trim.Max.X; x++ {
			c := out.NRGBAAt(x, y)
			spill := min(int(c.R), int(c.B)) - int(c.G)
			if c.A == 0 || spill <= 8 {
				continue
			}
			if out.NRGBAAt(x-1, y).A != 0 && out.NRGBAAt(x+1, y).A != 0 &&
				out.NRGBAAt(x, y-1).A != 0 && out.NRGBAAt(x, y+1).A != 0 {
				continue
			}
			c.R -= uint8(spill)
			c.B -= uint8(spill)
			c.A = uint8(int(c.A) * (255 - min(192, 2*spill)) / 255)
			out.SetNRGBA(x, y, c)
		}
	}
	return out.SubImage(foreground.Inset(-3).Intersect(bounds)), nil
}
