"""Verify an entire recorded passage using independent local Faster Whisper."""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unicodedata

import numpy as np
from faster_whisper import WhisperModel
from num2words import num2words


WORD = re.compile(r"\d+(?:[.,]\d+)?|[^\W\d_]+(?:['’][^\W\d_]+)*")
OPEN_COMPOUNDS = {
    "en": re.compile(r"\b(house\s+work|near\s+by|bed\s+room)\b", re.IGNORECASE),
    "ru": re.compile(r"\bв\s+припрыжку\b", re.IGNORECASE),
}
# The Scottish National Dictionary records hi-spy and high-spy as the same game.
# Spanish editions can retain the English name.
HIGH_SPY = re.compile(r"\bhigh(?=[\s-]+spy\b)", re.IGNORECASE)
HIGH_SPY_LANGUAGES = {"en", "es"}
# A Spanish recognizer may transcribe the loanword using its English spelling.
SPANISH_LOANWORDS = {"biscuit": "bisquet", "biscuits": "bisquets"}
UNSEGMENTED = {"ja", "km", "lo", "my", "th", "yue", "zh"}
ASR_RATE = 16000


def letters(value):
    return "".join(char for char in unicodedata.normalize("NFKD", value.casefold())
                   if char.isalnum())


def say_number(value, language):
    try:
        numeric = value.replace(",", ".")
        parsed = float(numeric) if "." in numeric else int(numeric)
        return num2words(parsed, lang=language)
    except (ValueError, OverflowError, NotImplementedError):
        return value


def words(text, language):
    compound = OPEN_COMPOUNDS.get(language)
    if compound:
        # Open and closed spellings of these words share the same sounds.
        text = compound.sub(lambda match: letters(match[0]), text)
    if language in HIGH_SPY_LANGUAGES:
        text = HIGH_SPY.sub("hi", text)
    for match in WORD.finditer(text):
        word = match.group()
        spoken = say_number(word, language) if word[0].isdecimal() else word
        for token in WORD.findall(spoken):
            token = letters(token)
            if language == "es":
                token = SPANISH_LOANWORDS.get(token, token)
            yield "mama" if language == "en" and token == "mamma" else token


def normalized(text, language):
    """Return comparable characters with their byte ranges in the input."""
    offsets = [0]
    for char in text:
        offsets.append(offsets[-1] + len(char.encode("utf-8")))

    for match in WORD.finditer(text):
        value = match.group()
        if value[0].isdecimal():
            spoken = say_number(value, language)
            for char in letters(spoken):
                yield char, offsets[match.start()], offsets[match.end()]
        elif language == "en" and value.casefold() == "mamma":
            # Keep the full printed character range for this spelling of mama.
            for char, start, end in (("m", 0, 1), ("a", 1, 2), ("m", 2, 4), ("a", 4, 5)):
                yield char, offsets[match.start() + start], offsets[match.start() + end]
        else:
            spelling = SPANISH_LOANWORDS.get(value.casefold(), value) if language == "es" else value
            for index, char in enumerate(spelling, match.start()):
                for item in letters(char):
                    yield item, offsets[index], offsets[index + 1]


def game_spelling(text, points, language):
    """Use the same letters for the attested spellings, preserving their full range."""
    if language in HIGH_SPY_LANGUAGES:
        for match in reversed(list(HIGH_SPY.finditer(text))):
            first = sum(1 for _ in normalized(text[:match.start()], language))
            if "".join(point[0] for point in points[first:first + 4]) == "high":
                points[first + 1:first + 4] = [("i", points[first + 1][1], points[first + 3][2])]
    return points


def silent_span(segment, audio):
    # Require independent evidence from both channels before omitting a
    # high-no-speech transcription. Weak speech remains eligible for review.
    if segment.no_speech_prob < 0.85:
        return None
    start = math.floor(segment.start * ASR_RATE)
    end = math.ceil(segment.end * ASR_RATE)
    if start < 0 or end <= start or end > len(audio):
        return None
    peak = float(np.max(np.abs(audio[start:end])))
    if peak >= 10 ** (-55 / 20):
        return None
    return {"startMs": round(segment.start * 1000), "endMs": round(segment.end * 1000),
            "peakDbfs": round(20 * math.log10(peak), 1) if peak else None,
            "noSpeechProbability": round(segment.no_speech_prob, 3), "transcript": segment.text}


def recognize(model, mono, audio, language, use_vad):
    segments, _ = model.transcribe(mono, language=language, beam_size=5,
                                   temperature=0, word_timestamps=True, vad_filter=use_vad,
                                   condition_on_previous_text=False)
    transcript = []
    spoken = []
    ignored = []
    for segment in segments:
        silence = silent_span(segment, audio)
        if silence is not None:
            ignored.append(silence)
            continue
        for word in segment.words or []:
            transcript.append(word.word)
            chars = list(normalized(word.word, language))
            start, end = round(word.start * 1000), round(word.end * 1000)
            for i, (char, _, _) in enumerate(chars):
                spoken.append((char, start + (end - start) * i // len(chars),
                                start + (end - start) * (i + 1) // len(chars)))
    text = "".join(transcript)
    return text, game_spelling(text, spoken, language), ignored


def decode_pcm(source, channels, start_ms=0):
    seek = ["-ss", f"{start_ms / 1000:.3f}"] if start_ms else []
    pcm = subprocess.check_output([
        "ffmpeg", "-nostdin", "-v", "error", "-xerror", *seek, "-i", str(source),
        "-map", "0:a:0", "-ac", str(channels), "-ar", str(ASR_RATE), "-f", "f32le", "pipe:1",
    ])
    return np.frombuffer(pcm, dtype="<f4")


def repeated_echo_delay(samples):
    """Find a coherent delayed copy across separate stretches of speech."""
    audio = np.diff(samples.astype(np.float64, copy=False))
    minimum = int(ASR_RATE * 0.035)
    maximum = int(ASR_RATE * 0.75)
    window = min(2 * ASR_RATE, len(audio) // 2)
    minimum_overlap = ASR_RATE // 4
    if window < minimum + minimum_overlap:
        return None
    tolerance = int(ASR_RATE * 0.001)
    votes = []
    for offset in range(0, len(audio), window):
        frame = audio[offset:offset + window]
        if len(frame) < min(window, ASR_RATE):
            break
        last_lag = min(maximum, len(frame) - minimum_overlap)
        squares = np.concatenate(([0.0], np.cumsum(frame ** 2)))
        if squares[-1] < len(frame) * 1e-8:
            continue
        size = 1 << (2 * len(frame) - 1).bit_length()
        spectrum = np.fft.rfft(frame, size)
        correlation = np.fft.irfft(np.abs(spectrum) ** 2, size)[:last_lag + 1]
        lags = np.arange(len(correlation))
        energy = np.sqrt((squares[len(frame) - lags]) * (squares[-1] - squares[lags]))
        correlation = np.divide(correlation, energy, out=np.zeros_like(correlation), where=energy > 1e-10)
        peak = minimum + int(np.argmax(correlation[minimum:]))
        if correlation[peak] >= 0.18:
            votes.append(peak)
    for lag in votes:
        if sum(abs(lag - other) <= tolerance for other in votes) >= 2:
            return round(lag * 1000 / ASR_RATE)
    return None


def verify(request, source, audio, context=None):
    language = request["language"].split("-")[0]
    model = WhisperModel(request["asrModel"], device="cpu", compute_type="int8")
    mono = decode_pcm(source, 1)
    samples = decode_pcm(source, 2).reshape(-1, 2)
    script = request["script"]
    expected = game_spelling(script, list(normalized(script, language)), language)
    compare = expected
    prefix_chars = prefix_ms = 0
    if context:
        with open(context["audio"], "rb") as reference:
            if hashlib.sha256(reference.read()).hexdigest() != context["sha256"]:
                raise ValueError("The preceding verified narration changed.")
        prefix = decode_pcm(context["audio"], 2, context["startMs"]).reshape(-1, 2)
        prefix_ms = round(len(prefix) * 1000 / ASR_RATE)
        prefix_text = context["script"]
        prefix_points = game_spelling(prefix_text, list(normalized(prefix_text, language)), language)
        prefix_chars = len(prefix_points)
        if not prefix_ms or not prefix_chars:
            raise ValueError("The preceding narration has no timed speech.")
        mono = np.concatenate((prefix.mean(axis=1), mono))
        samples = np.concatenate((prefix, samples))
        compare = prefix_points + expected
        script = prefix_text + " " + script
    expected_text = "".join(item[0] for item in compare)
    expected_words = list(words(script, language))
    inconclusive = []
    for use_vad in (True, False):
        transcript, spoken, ignored = recognize(model, mono, samples, language, use_vad)
        answer = {"accepted": False, "transcript": transcript, "vadFilter": use_vad,
                  "findings": [], "ignoredSilentSegments": ignored}
        actual_text = "".join(item[0] for item in spoken)
        if not actual_text or expected_text != actual_text:
            offset = next((i for i, (a, b) in enumerate(zip(expected_text, actual_text)) if a != b),
                          min(len(expected_text), len(actual_text)))
            answer["mismatchOffset"] = offset
            answer["findings"].append(
                f"Full script mismatch at normalized character {offset + 1}. "
                f"Expected {expected_text[offset:offset + 26]!r}, heard {actual_text[offset:offset + 26]!r}."
            )
            inconclusive.append((offset, answer))
            continue
        if language not in UNSEGMENTED and expected_words != list(words(transcript, language)):
            answer["findings"].append("The transcript and script disagree on spoken word boundaries.")
            inconclusive.append((len(expected_text), answer))
            continue
        break
    else:
        # The fallback checks low-energy openings that voice detection can
        # discard. Both passes decode independently of the expected words.
        return max(inconclusive, key=lambda item: item[0])[1]

    if context:
        if spoken[prefix_chars - 1][2] > prefix_ms + 250 or spoken[prefix_chars][1] < prefix_ms - 250:
            answer["findings"].append("The recognizer could not separate preceding speech from the passage.")
            return answer
        spoken = [(char, max(0, start - prefix_ms), max(0, end - prefix_ms))
                  for char, start, end in spoken[prefix_chars:]]
        answer["spokenContext"] = {**context, "durationMs": prefix_ms}

    probe = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(source)],
        text=True,
    )
    total_ms = round(float(probe) * 1000)
    start_ms = max(0, spoken[0][1] - 230)
    end_ms = min(total_ms, spoken[-1][2] + 450)
    duration_ms = end_ms - start_ms
    if duration_ms <= 0 or spoken[-1][2] > total_ms:
        answer["findings"].append("Speech timestamps are outside the downloaded audio.")
        return answer

    with tempfile.TemporaryDirectory(dir=audio.parent) as directory:
        staged = Path(directory) / "passage.wav"
        subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-ss", f"{start_ms / 1000:.3f}", "-i", str(source),
            "-map", "0:a:0", "-af", f"aresample=48000,apad,atrim=end_sample={duration_ms * 48}",
            "-ac", "1", "-c:a", "pcm_s16le", str(staged),
        ], check=True)
        os.replace(staged, audio)

    timings = []
    for (_, byte_start, byte_end), (_, start, end) in zip(expected, spoken, strict=True):
        timings.append({"start": byte_start, "end": byte_end,
                        "startMs": start - start_ms, "endMs": end - start_ms})
    return {**answer, "accepted": True, "durationMs": duration_ms, "timings": timings}


def verify_with_fallback(request, source, audio, reject_echo=False):
    if reject_echo:
        delay = repeated_echo_delay(decode_pcm(source, 1))
        if delay is not None:
            return {"accepted": False, "findings": [
                f"Repeated waveform consistent with an echo at about {delay} ms."
            ], "echoDelayMs": delay}
    primary_model = request["asrModel"]
    primary = {**verify(request, source, audio), "recognizer": primary_model}
    fallback_model = os.environ.get("BOOK_ONBOARD_ASR_FALLBACK_MODEL")
    if primary["accepted"]:
        return primary

    # Both recognizers decode the audio without receiving the expected text.
    # The second model must pass the same full-script and timing checks.
    models = [primary_model]
    if fallback_model and fallback_model != primary_model:
        models.append(fallback_model)
        fallback = {**verify({**request, "asrModel": fallback_model}, source, audio),
                    "recognizer": fallback_model}
        if fallback["accepted"]:
            return {**fallback, "alternateVerification": primary}
        primary["alternateVerification"] = fallback

    context = request.get("spokenContext")
    failures = [primary, primary.get("alternateVerification", {})]
    if context and any(item.get("mismatchOffset", 16) < 16 for item in failures):
        for model in models:
            contextual = {**verify({**request, "asrModel": model}, source, audio, context), "recognizer": model}
            if contextual["accepted"]:
                return {**contextual, "alternateVerification": primary}
            primary["contextualVerification"] = contextual
    return primary


def main():
    request, source, audio, output = map(Path, sys.argv[1:5])
    options = sys.argv[5:]
    if options not in ([], ["--reject-echo"]):
        raise SystemExit("Expected only the optional --reject-echo flag")
    reject_echo = bool(options)
    answer = verify_with_fallback(json.loads(request.read_text(encoding="utf-8")), source, audio, reject_echo)
    fd, staged = tempfile.mkstemp(dir=output.parent, suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(answer, handle, ensure_ascii=False)
        os.replace(staged, output)
    finally:
        Path(staged).unlink(missing_ok=True)


if __name__ == "__main__":
    main()
