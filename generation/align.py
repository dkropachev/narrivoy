"""Align completed narration using local MFA and upstream release models."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import unicodedata
import wave

MODELS = {
    'en': ('english_us_arpa', 'english_us_arpa'),
    'es': ('spanish_mfa', 'spanish_spain_mfa'),
    'ru': ('russian_mfa', 'russian_mfa'),
}

def normalize(text):
    return re.findall(r"[^\W_]+(?:'[^\W_]+)*", unicodedata.normalize('NFC', text).lower().replace('’', "'"), re.UNICODE)

def run(root, lang):
    root = Path(root).resolve()
    document = root / 'reader-draft.json'
    book = json.loads(document.read_text())
    edition = book['editions'][lang]
    model_root = Path(os.environ.get('MFA_MODELS', '.runtime/models')).resolve()
    prefix = Path(os.environ.get('MFA_PREFIX', '.runtime/mfa')).resolve()
    env = dict(os.environ, PATH=str(prefix / 'bin') + os.pathsep + os.environ['PATH'])
    acoustic, dictionary = MODELS[lang]
    for p in [model_root / (acoustic + '.zip'), model_root / (dictionary + '.dict')]:
        if not p.is_file():
            raise RuntimeError(f'Missing upstream MFA model: {p}; run generation/setup-mfa.py')
    corpus, output = root / 'work' / ('corpus-' + lang), root / 'work' / ('aligned-' + lang)
    corpus.mkdir(exist_ok=True)
    for passage in edition['passages']:
        audio = root / 'work' / f"{lang}-{passage['id']}.wav"
        checkpoint = root / 'work' / f"{lang}-{passage['id']}-speech.json"
        evidence = json.loads(checkpoint.read_text())
        if normalize(evidence['result']['transcript']) != normalize(passage['text']):
            raise RuntimeError('Speech evidence does not match approved text')
        if hashlib.sha256(audio.read_bytes()).hexdigest() != evidence['result']['sha256']:
            raise RuntimeError('Narration audio checksum differs from speech checkpoint')
        shutil.copyfile(audio, corpus / (passage['id'] + '.wav'))
        (corpus / (passage['id'] + '.lab')).write_text(' '.join(normalize(passage['text'])))
    # Expand missing vocabulary locally before alignment; named characters get a
    # reviewed pronunciation, ordinary inflections use the matching upstream G2P.
    lexicon = model_root / (dictionary + '.dict')
    lexicon_text = lexicon.read_text()
    known = {line.split()[0].lower() for line in lexicon_text.splitlines() if line.strip()}
    pronunciation_file = root / 'pronunciations.json'
    custom = json.loads(pronunciation_file.read_text()).get(lang, {}) if pronunciation_file.exists() else {}
    additions = [word + '\t' + phones for word, options in custom.items() for phones in options]
    known.update(custom)
    needed = set(t for p in edition['passages'] for t in normalize(p['text']))
    missing = sorted(needed - known)
    if missing:
        g2p = model_root / (dictionary + '_g2p.zip')
        if not g2p.exists():
            raise RuntimeError(f'Missing dictionary vocabulary: {missing}; supply reviewed pronunciations or a matching upstream G2P model')
        words = root / 'work' / (lang + '-oovs.txt'); words.write_text('\n'.join(missing) + '\n')
        generated = root / 'work' / (lang + '-oovs.dict')
        subprocess.run([str(prefix / 'bin/mfa'), 'g2p', str(words), str(g2p), str(generated), '--num_jobs', '2', '--overwrite'], env=env, check=True)
        additions.extend(generated.read_text().splitlines())
        known.update(line.split()[0] for line in generated.read_text().splitlines() if line.strip())
        if needed - known:
            raise RuntimeError(f'Unresolved alignment vocabulary: {sorted(needed-known)}')
    merged = root / 'work' / (lang + '-alignment.dict')
    merged.write_text(lexicon_text.rstrip() + '\n' + '\n'.join(additions) + '\n')
    command = [str(prefix / 'bin/mfa'), 'align', str(corpus), str(merged),
                    str(model_root / (acoustic + '.zip')), str(output), '--output_format', 'json',
                    '--clean', '--single_speaker', '--num_jobs', '2', '--beam', '100', '--retry_beam', '400']
    child = subprocess.Popen(command, env=env, start_new_session=True)
    def cancel(signum, frame):
        os.killpg(child.pid, signal.SIGTERM)
        child.wait(timeout=10)
        raise SystemExit(128 + signum)
    previous = signal.signal(signal.SIGTERM, cancel)
    try:
        if child.wait() != 0:
            raise RuntimeError('MFA alignment failed; inspect the retained alignment logs')
    finally:
        signal.signal(signal.SIGTERM, previous)
    offset, pcm, audio_format = 0, [], None
    for passage in edition['passages']:
        with wave.open(str(corpus / (passage['id'] + '.wav'))) as w:
            fmt = (w.getnchannels(), w.getsampwidth(), w.getframerate())
            if audio_format and audio_format != fmt:
                raise RuntimeError('Narration chunk formats differ')
            audio_format = fmt
            duration = w.getnframes() / w.getframerate()
            pcm.append(w.readframes(w.getnframes()))
        alignment = json.loads((output / (passage['id'] + '.json')).read_text())
        entries = [x for x in alignment['tiers']['words']['entries'] if x[2].strip()]
        expected = [t for word in passage['words'] for t in normalize(word['text'])]
        actual = [x[2].lower() for x in entries]
        if expected != actual:
            raise RuntimeError(f"MFA word coverage mismatch in {lang}/{passage['id']}: {actual}")
        idx = 0
        for word in passage['words']:
            count = len(normalize(word['text']))
            if count == 0:
                raise RuntimeError('Standalone punctuation needs explicit editorial attachment')
            word['start'] = round((offset + entries[idx][0]) * 1000)
            word['end'] = round((offset + entries[idx + count - 1][1]) * 1000)
            idx += count
        offset += duration
    audio_dir = root / 'audio'
    audio_dir.mkdir(exist_ok=True)
    with wave.open(str(audio_dir / (lang + '.wav')), 'wb') as w:
        w.setnchannels(audio_format[0]); w.setsampwidth(audio_format[1]); w.setframerate(audio_format[2])
        w.writeframes(b''.join(pcm))
    edition.update(audio='audio/' + lang + '.wav', duration=round(offset * 1000), alignment='mfa', transcriptVerified=True)
    evidence_file = root / 'narration.json'
    proof = json.loads(evidence_file.read_text()) if evidence_file.exists() else {'editions': {}, 'models': json.loads((model_root / 'provenance.json').read_text())}
    proof['models'] = json.loads((model_root / 'provenance.json').read_text())
    proof['editions'][lang] = {'transcript': ' '.join(p['text'] for p in edition['passages']), 'audioSha256': hashlib.sha256((audio_dir / (lang + '.wav')).read_bytes()).hexdigest(), 'sampleRate': audio_format[2], 'channels': audio_format[0], 'duration': edition['duration'], 'dictionarySha256': hashlib.sha256(merged.read_bytes()).hexdigest(), 'pronunciationOverrides': custom, 'alignmentToolVersion': '3.3.9'}
    proof_tmp = evidence_file.with_suffix('.tmp')
    proof_tmp.write_text(json.dumps(proof, ensure_ascii=False, indent=2)); proof_tmp.replace(evidence_file)
    tmp = document.with_suffix('.tmp')
    tmp.write_text(json.dumps(book, ensure_ascii=False, indent=2))
    tmp.replace(document)
    print(f'Aligned {lang}: {len(expected)} final-passage words, {offset:.2f}s total')

if __name__ == '__main__':
    run(sys.argv[1], sys.argv[2])
