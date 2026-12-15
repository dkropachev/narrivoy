package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"io"
	"path/filepath"
	"strings"
)

const motionImageEdit = "Edit the first attached image in place. The second image is the approved still."

type motionArtworkRejected struct {
	shot, layer string
	findings    []string
}

func (e *motionArtworkRejected) Error() string {
	return fmt.Sprintf("review rejected motion artwork %s/%s: %s", e.shot, e.layer, strings.Join(e.findings, "; "))
}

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
			path, err := makeMotionImage(ctx, s, e, p, story.ID, section, shot.ID, "background", plate, reference, 0)
			if err != nil {
				return nil, err
			}
			paths = append(paths, path)
		}
		for _, layer := range shot.Layers {
			prompt := "Use the attached still as a visual reference. Render one isolated sprite, tight around the entire subject, preserving the exact art style and perspective. Use solid pure magenta (#ff00ff) everywhere around the subject. No horizon, shadow or other objects. " + layer.Brief
			// Match the layer's display size within a representative reader frame.
			// Keep a minimum proof size for reviewing small silhouettes.
			const reviewFrame = 768
			proofSize := max(96, min(1024, int(reviewFrame*max(layer.Width, layer.Height)*max(layer.From.Scale, layer.To.Scale))))
			path, err := makeMotionImage(ctx, s, e, p, story.ID, section, shot.ID, layer.ID, prompt, reference, proofSize)
			if err != nil {
				return nil, err
			}
			paths = append(paths, path)
		}
	}
	return paths, nil
}

func makeMotionImage(ctx context.Context, s *runState, e engine, p providers, story string, section int, shot, layer, prompt string, reference artifact, spriteProofSize int) (string, error) {
	path := layerPath(story, section, shot, layer)
	key := fmt.Sprintf("%s/media/section-%04d/motion/%s/%s", story, section+1, shot, layer)
	reviewPrompt := "Inspect the first image as a background plate for a layered shot. The second image is the approved reference still. The written brief identifies what to remove. Check that the subject was removed, the missing area was cleanly filled, and the framing and static details align at reader size. Reject visible artifacts, doubled subjects, or displaced objects that disrupt the composite."
	reviewSize := 1024
	if spriteProofSize > 0 {
		reviewSize = spriteProofSize
		reviewPrompt = "Inspect the first image as a cutout for a moving layer, over a paper-colored matte after chroma keying. The proof shows the approximate size of the cutout in the finished illustration. The second image is the approved reference still. Reject visible key spill, unwanted scenery, clipped silhouettes, broken anatomy, the wrong subject, or a pose or perspective that makes the intended action unreadable. A faint one-pixel fringe from antialiasing is acceptable at reader size. Timing, movement and layer placement are verified separately."
	}
	reviewPrompt += " The finished shot has a separate human review. Approve coherent artwork with no blocking defect. Ordinary differences in hue, line weight, texture, and small pose details are acceptable if the subject, action and visual continuity are clear. Report only visible blocking defects that require a correction."
	err := e.worker(ctx, func() error {
		_, err := checkpoint(ctx, s, key, []any{prompt, reference, reviewPrompt, reviewSize, s.data.Config.ImageModel, s.data.CodexTransport}, func() (stepResult[string], error) {
			var out stepResult[string]
			var previous *artifact
			fresh := 0
			for attempt := 1; fresh < mediaCandidatesPerRun; attempt++ {
				candidate := fmt.Sprintf("%s/candidate-%d", key, attempt)
				brief := prompt
				refs := []artifact{reference}
				if previous != nil {
					brief = motionImageEdit + " Preserve the existing composition and details apart from these corrections:\n- " +
						strings.Join(out.Findings, "\n- ") + "\n\nOriginal artwork brief:\n" + prompt
					refs = []artifact{*previous, reference}
				}
				data, id, err := requestImage(ctx, s, p.media, candidate, brief, refs)
				if errors.Is(err, errNoImage) {
					// This was a completed session with no image. Use a different
					// checkpoint to retry without replaying the same instruction.
					candidate += "/required-edit"
					brief += "\nCall the image tool and return its PNG. A written answer cannot be used here."
					data, id, err = requestImage(ctx, s, p.media, candidate, brief, refs)
					if errors.Is(err, errNoImage) {
						out.Findings = []string{errNoImage.Error()}
						return out, &motionArtworkRejected{shot, layer, out.Findings}
					}
				}
				if err != nil {
					return out, err
				}
				generated := artifact{imageRequestPath(s, candidate, brief, refs), digest(data)}
				var keyingError error
				reviewData := data
				if spriteProofSize > 0 {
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
				review, err := checkpoint(ctx, s, candidate+"/review", []any{prompt, reviewPrompt, reviewSize, reference, digest(data)}, func() (stepResult[verdict], error) {
					fresh++
					if keyingError != nil {
						finding := verdict{Findings: []string{keyingError.Error()}}
						return stepResult[verdict]{Value: finding, Findings: finding.Findings}, nil
					}
					return reviewImage(ctx, s, e, reviewPrompt, map[string]string{"brief": prompt}, reviewData, []artifact{reference}, id, reviewSize)
				})
				if err != nil {
					return out, err
				}
				out.Findings = review.Findings
				if !review.Approved {
					previous = &generated
					continue
				}
				out.Value, out.Paths = path, []string{path}
				return out, atomicFile(filepath.Join(s.root, path), func(w io.Writer) error {
					_, err := w.Write(data)
					return err
				})
			}
			return out, &motionArtworkRejected{shot, layer, out.Findings}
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
	matte := image.NewAlpha(bounds)
	foreground := image.Rectangle{}
	clear := 0
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			c := color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA)
			if c.A < 16 {
				clear++
				continue
			}
			if c.R > 130 && c.B > 130 && int(c.G)+65 < min(int(c.R), int(c.B)) {
				matte.SetAlpha(x, y, color.Alpha{A: 255})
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
	// Antialiased source images can carry the key several pixels into the
	// fur or ink. Scale the cleanup with source resolution and keep it near
	// the magenta matte so interior colors and native alpha edges survive.
	radius := max(1, min(4, min(bounds.Dx(), bounds.Dy())/256))
	for y := foreground.Min.Y; y < foreground.Max.Y; y++ {
		for x := foreground.Min.X; x < foreground.Max.X; x++ {
			c := out.NRGBAAt(x, y)
			spill := min(int(c.R), int(c.B)) - int(c.G)
			// Magenta mixed into warm fur or ink can look salmon even
			// when its blue channel is slightly below green.
			warmFringe := int(c.R)-int(c.G) > 35 && int(c.B)+16 > int(c.G)
			if c.A == 0 || (spill <= 8 && !warmFringe) {
				continue
			}
			touchesMatte := false
			for dy := -radius; dy <= radius && !touchesMatte; dy++ {
				for dx := -radius; dx <= radius; dx++ {
					if matte.AlphaAt(x+dx, y+dy).A != 0 {
						touchesMatte = true
						break
					}
				}
			}
			if !touchesMatte {
				continue
			}
			if spill > 8 {
				c.R -= uint8(spill)
				c.B -= uint8(spill)
				c.A = uint8(int(c.A) * (255 - min(192, 2*spill)) / 255)
			}
			if warmFringe {
				blueLimit := max(0, int(c.G)-min(36, (int(c.R)-int(c.G))/2))
				c.B = uint8(min(int(c.B), blueLimit))
			}
			out.SetNRGBA(x, y, c)
		}
	}
	return out.SubImage(foreground.Inset(-3).Intersect(bounds)), nil
}
