use std::{
    collections::{HashMap, HashSet},
    io::{Cursor, Read},
    sync::LazyLock,
};

use anyhow::{Context, Result, ensure};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;

use crate::{
    api::{valid_book_id, valid_hash},
    ownership::hash,
};

pub const MAX_SIZE: u64 = 200 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
pub struct Publication {
    pub object: String,
    pub sha256: String,
    pub size: u64,
}

impl Publication {
    pub fn validate(&self) -> Result<()> {
        static OBJECT: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"^packages/[a-z0-9][a-z0-9-]{0,95}/v[1-9][0-9]*/[a-f0-9]{64}\.bookpack$")
                .unwrap()
        });
        ensure!(
            OBJECT.is_match(&self.object)
                && valid_hash(&self.sha256)
                && (1..=MAX_SIZE).contains(&self.size),
            "Invalid publication manifest"
        );
        Ok(())
    }
}

pub struct Validated {
    pub publication: Publication,
    pub id: String,
    pub version: i32,
    pub metadata: Value,
    pub excerpts: Value,
    pub cover: Option<(&'static str, Vec<u8>)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Book {
    format_version: u8,
    id: String,
    version: i32,
    author: String,
    classification: Option<Classification>,
    source_language: String,
    cover: String,
    scenes: Vec<Scene>,
    beats: Vec<Beat>,
    editions: Localized<Option<Edition>>,
}

#[derive(Deserialize, Serialize)]
struct Classification {
    #[serde(skip_serializing_if = "Option::is_none")]
    audiences: Option<Vec<Audience>>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    kind: Option<BookType>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Audience {
    Kids,
    Teens,
    Adults,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum BookType {
    ShortStory,
    Novel,
    Nonfiction,
}

#[derive(Deserialize)]
struct Localized<T> {
    es: T,
    en: T,
    ru: T,
}

impl<T> Localized<T> {
    fn entries(&self) -> [(&'static str, &T); 3] {
        [("es", &self.es), ("en", &self.en), ("ru", &self.ru)]
    }
}

#[derive(Deserialize)]
struct Scene {
    id: String,
    title: String,
    background: String,
    layers: Vec<Layer>,
}

#[derive(Deserialize)]
struct Layer {
    id: String,
    asset: String,
    x: f64,
    y: f64,
    width: f64,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Action {
    Drift,
    Flicker,
    Sweep,
    Open,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Beat {
    id: String,
    scene_id: String,
    action: Action,
    layer_id: String,
    words: Localized<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Edition {
    language: String,
    title: String,
    audio: String,
    narrator: Option<String>,
    narrator_id: Option<String>,
    #[serde(rename = "narratorDescription")]
    _narrator_description: Option<String>,
    duration: u64,
    alignment: String,
    transcript_verified: bool,
    #[serde(default)]
    narrations: Vec<Narration>,
    passages: Vec<Passage>,
    cues: Vec<Cue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Narration {
    id: String,
    title: String,
    audio: String,
    #[serde(rename = "description")]
    _description: Option<String>,
    duration: u64,
    alignment: String,
    transcript_verified: bool,
    words: Vec<Timing>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Passage {
    id: String,
    scene_id: String,
    title: String,
    text: String,
    words: Vec<Word>,
}

#[derive(Deserialize)]
struct Word {
    #[serde(flatten)]
    timing: Timing,
    text: String,
    meanings: Option<Localized<String>>,
}

#[derive(Deserialize)]
struct Timing {
    id: String,
    start: u64,
    end: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cue {
    id: String,
    scene_id: String,
    layer_id: String,
    word_id: String,
    action: Action,
    duration: u64,
    #[serde(rename = "repeat")]
    _repeat: bool,
}

fn valid_id(id: &str) -> bool {
    static ID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9_-]{0,95}$").unwrap());
    ID.is_match(id)
}

fn asset(path: &str) -> bool {
    static ASSET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[a-zA-Z0-9_/-]+\.(png|jpg|webp|wav|m4a|mp3|json)$").unwrap()
    });
    ASSET.is_match(path) && path.split('/').all(|part| !part.is_empty())
}

fn unique<'a>(values: impl IntoIterator<Item = &'a str>, what: &str) -> Result<()> {
    let mut seen = HashSet::new();
    for value in values {
        ensure!(seen.insert(value), "Duplicate {what}");
    }
    Ok(())
}

fn alignment(kind: &str, verified: bool, duration: u64, legacy: bool) -> Result<()> {
    ensure!(
        (kind == "mfa" || (!legacy && kind == "whisper"))
            && verified
            && duration > 0
            && duration <= 9_007_199_254_740_991,
        "Invalid narration alignment"
    );
    Ok(())
}

fn normalized(text: &str) -> Vec<String> {
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]+(?:'[\p{L}]+)*").unwrap());
    let text: String = text
        .to_lowercase()
        .nfc()
        .collect::<String>()
        .replace('’', "'");
    WORD.find_iter(&text)
        .map(|word| word.as_str().to_owned())
        .collect()
}

fn validate_book(book: &Book) -> Result<()> {
    let legacy = book.format_version == 1;
    ensure!(
        matches!(book.format_version, 1 | 2)
            && book.version > 0
            && valid_book_id(&book.id)
            && !book.author.is_empty()
            && asset(&book.cover)
            && !book.scenes.is_empty(),
        "Invalid book metadata"
    );
    ensure!(
        !legacy
            || (book.source_language == "es"
                && book.scenes.len() == 6
                && book
                    .editions
                    .entries()
                    .iter()
                    .all(|(_, edition)| edition.is_some())),
        "Incomplete format 1 book"
    );
    source_edition(book)?;
    unique(book.scenes.iter().map(|scene| scene.id.as_str()), "scene")?;
    unique(book.beats.iter().map(|beat| beat.id.as_str()), "beat")?;
    let scenes: HashMap<_, _> = book
        .scenes
        .iter()
        .map(|scene| (scene.id.as_str(), scene))
        .collect();
    for scene in &book.scenes {
        ensure!(
            valid_id(&scene.id) && !scene.title.is_empty() && asset(&scene.background),
            "Invalid scene"
        );
        unique(scene.layers.iter().map(|layer| layer.id.as_str()), "layer")?;
        for layer in &scene.layers {
            ensure!(
                valid_id(&layer.id)
                    && asset(&layer.asset)
                    && (0.0..=1.0).contains(&layer.x)
                    && (0.0..=1.0).contains(&layer.y)
                    && layer.width > 0.0
                    && layer.width <= 2.0,
                "Invalid layer"
            );
        }
    }
    for beat in &book.beats {
        ensure!(
            valid_id(&beat.id)
                && valid_id(&beat.scene_id)
                && valid_id(&beat.layer_id)
                && beat.words.entries().iter().all(|(_, id)| valid_id(id)),
            "Invalid beat"
        );
    }
    for (index, (lang, edition)) in book.editions.entries().into_iter().enumerate() {
        let Some(edition) = edition else { continue };
        ensure!(
            edition.language == lang
                && !edition.title.is_empty()
                && asset(&edition.audio)
                && !edition.passages.is_empty(),
            "Invalid edition"
        );
        alignment(
            &edition.alignment,
            edition.transcript_verified,
            edition.duration,
            legacy,
        )?;
        if let Some(id) = &edition.narrator_id {
            ensure!(
                valid_id(id)
                    && id != "default"
                    && edition
                        .narrator
                        .as_ref()
                        .is_some_and(|name| !name.trim().is_empty()),
                "Named primary narration requires a valid ID and title"
            );
        }
        unique(
            std::iter::once(edition.narrator_id.as_deref().unwrap_or("default"))
                .chain(edition.narrations.iter().map(|n| n.id.as_str())),
            "narration",
        )?;
        unique(
            std::iter::once(edition.audio.as_str())
                .chain(edition.narrations.iter().map(|n| n.audio.as_str())),
            "narration audio",
        )?;
        unique(edition.passages.iter().map(|p| p.id.as_str()), "passage")?;
        unique(edition.cues.iter().map(|cue| cue.id.as_str()), "cue")?;
        let mut words = HashMap::new();
        let mut previous = 0;
        let mut covered = HashSet::new();
        for passage in &edition.passages {
            ensure!(
                scenes.contains_key(passage.scene_id.as_str())
                    && valid_id(&passage.id)
                    && !passage.title.is_empty()
                    && !passage.text.is_empty()
                    && !passage.words.is_empty(),
                "Invalid passage"
            );
            covered.insert(passage.scene_id.as_str());
            let spoken = passage
                .words
                .iter()
                .map(|w| w.text.as_str())
                .collect::<Vec<_>>()
                .join(" ");
            ensure!(
                passage
                    .text
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    == spoken,
                "Incomplete word coverage"
            );
            for word in &passage.words {
                ensure!(
                    !word.text.is_empty()
                        && word.meanings.as_ref().map_or(!legacy, |meanings| {
                            meanings.entries().iter().all(|(_, text)| !text.is_empty())
                        }),
                    "Invalid word"
                );
                ensure!(
                    words
                        .insert(word.timing.id.as_str(), passage.scene_id.as_str())
                        .is_none(),
                    "Duplicate word"
                );
                previous = check_timing(&word.timing, previous, edition.duration)?;
            }
        }
        ensure!(covered.len() == scenes.len(), "All scenes must be covered");
        for narration in &edition.narrations {
            ensure!(
                valid_id(&narration.id)
                    && narration.id != "default"
                    && !narration.title.is_empty()
                    && asset(&narration.audio),
                "Invalid alternate narration"
            );
            alignment(
                &narration.alignment,
                narration.transcript_verified,
                narration.duration,
                legacy,
            )?;
            let base = edition.passages.iter().flat_map(|p| &p.words);
            ensure!(
                narration.words.len() == words.len(),
                "Narration word coverage mismatch"
            );
            let mut end = 0;
            for (timing, word) in narration.words.iter().zip(base) {
                ensure!(
                    timing.id == word.timing.id,
                    "Narration word coverage mismatch"
                );
                end = check_timing(timing, end, narration.duration)?;
            }
        }
        for cue in &edition.cues {
            ensure!(
                valid_id(&cue.id)
                    && (100..=120000).contains(&cue.duration)
                    && words.get(cue.word_id.as_str()) == Some(&cue.scene_id.as_str())
                    && scenes.get(cue.scene_id.as_str()).is_some_and(|scene| scene
                        .layers
                        .iter()
                        .any(|layer| layer.id == cue.layer_id)),
                "Broken cue reference"
            );
        }
        for beat in &book.beats {
            let word = beat.words.entries()[index].1;
            ensure!(
                words.get(word.as_str()) == Some(&beat.scene_id.as_str())
                    && edition.cues.iter().any(|cue| cue.id == beat.id
                        && cue.word_id == *word
                        && cue.action == beat.action
                        && cue.layer_id == beat.layer_id
                        && cue.scene_id == beat.scene_id),
                "Beat mapping mismatch"
            );
        }
        ensure!(edition.cues.len() == book.beats.len(), "Unmapped cue");
    }
    Ok(())
}

fn check_timing(word: &Timing, previous: u64, duration: u64) -> Result<u64> {
    ensure!(
        valid_id(&word.id)
            && word.start >= previous
            && word.end > word.start
            && word.end <= duration,
        "Invalid word timing"
    );
    Ok(word.end)
}

fn files(bytes: &[u8]) -> Result<HashMap<String, Vec<u8>>> {
    ensure!(
        (1..=MAX_SIZE).contains(&(bytes.len() as u64)),
        "Invalid package size"
    );
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))?;
    ensure!(archive.len() <= 1024, "Too many package files");
    ensure!(!archive.has_duplicate_names(), "Duplicate archive entry");
    let mut remaining = MAX_SIZE;
    let mut files = HashMap::new();
    for index in 0..archive.len() {
        let entry = archive.by_index(index)?;
        let name = std::str::from_utf8(entry.name_raw())?.to_owned();
        ensure!(
            !name.contains('\\')
                && name.split('/').all(|part| !matches!(part, "" | "." | ".."))
                && !entry.is_symlink()
                && !files.contains_key(&name),
            "Invalid archive entry"
        );
        let expected = entry.size();
        ensure!(expected <= remaining, "Package is too large");
        let mut content = Vec::new();
        entry.take(expected + 1).read_to_end(&mut content)?;
        ensure!(content.len() as u64 == expected, "Archive size mismatch");
        remaining -= expected;
        files.insert(name, content);
    }
    Ok(files)
}

fn validate_audio(audio: &[u8], duration: u64) -> Result<()> {
    ensure!(
        audio.len() >= 44
            && &audio[0..4] == b"RIFF"
            && &audio[8..12] == b"WAVE"
            && &audio[36..40] == b"data",
        "Unsupported or incomplete narration audio"
    );
    let u16_at = |offset| u16::from_le_bytes(audio[offset..offset + 2].try_into().unwrap());
    let u32_at = |offset| u32::from_le_bytes(audio[offset..offset + 4].try_into().unwrap());
    ensure!(
        u16_at(20) == 1 && u16_at(34) == 16,
        "Unsupported or incomplete narration audio"
    );
    let rate = f64::from(u32_at(24));
    let channels = f64::from(u16_at(22));
    let size = u32_at(40);
    ensure!(
        rate > 0.0
            && channels > 0.0
            && size as usize == audio.len() - 44
            && (f64::from(size) / (rate * channels * 2.0) * 1000.0 - duration as f64).abs() <= 2.0,
        "Narration duration differs from word timeline"
    );
    Ok(())
}

fn excerpt(passage: &Passage) -> Value {
    let original = passage.text.trim();
    let mut text: String = original.chars().take(600).collect();
    if text.len() < original.len() {
        static TRAILING_WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+\S*$").unwrap());
        if let Some(tail) = TRAILING_WORD.find(&text).filter(|tail| tail.start() > 0) {
            text.truncate(tail.start());
        }
        text.truncate(text.trim_end().len());
        text.push('…');
    }
    json!({"title": passage.title.chars().take(160).collect::<String>(), "text": text})
}

fn source_edition(book: &Book) -> Result<&Edition> {
    book.editions
        .entries()
        .into_iter()
        .find(|(language, _)| *language == book.source_language)
        .and_then(|(_, edition)| edition.as_ref())
        .context("Missing source edition")
}

pub fn validate(bytes: &[u8]) -> Result<Validated> {
    let mut files = files(bytes)?;
    let checks: HashMap<String, String> = serde_json::from_slice(
        files
            .get("checksums.json")
            .context("Missing checksums.json")?,
    )?;
    ensure!(
        !checks.contains_key("checksums.json") && checks.len() + 1 == files.len(),
        "Unlisted package entries"
    );
    for (name, expected) in &checks {
        ensure!(
            (matches!(name.as_str(), "source.json" | "book.json") || asset(name))
                && valid_hash(expected)
                && files
                    .get(name)
                    .is_some_and(|bytes| hash(bytes) == *expected),
            "Invalid package entry or checksum: {name}"
        );
    }
    let book: Book = serde_json::from_slice(files.get("book.json").context("Missing book.json")?)?;
    validate_book(&book)?;
    let mut required = vec![
        "source.json",
        "book.json",
        "narration.json",
        book.cover.as_str(),
    ];
    for scene in &book.scenes {
        required.push(&scene.background);
        required.extend(scene.layers.iter().map(|layer| layer.asset.as_str()));
    }
    for path in required {
        ensure!(
            checks.contains_key(path),
            "Missing required package file: {path}"
        );
    }
    #[derive(Deserialize)]
    struct Source {
        language: String,
        passages: Vec<SourcePassage>,
    }
    #[derive(Deserialize)]
    struct SourcePassage {
        text: String,
    }
    let source: Source = serde_json::from_slice(&files["source.json"])?;
    let source_text = source_edition(&book)?
        .passages
        .iter()
        .map(|p| p.text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    ensure!(
        source.language == book.source_language
            && normalized(
                &source
                    .passages
                    .iter()
                    .map(|p| p.text.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            ) == normalized(&source_text),
        "Source edition differs from original source"
    );
    let evidence: Value = serde_json::from_slice(&files["narration.json"])?;
    let mut titles = serde_json::Map::new();
    let mut excerpts = serde_json::Map::new();
    for (lang, edition) in book.editions.entries() {
        let Some(edition) = edition else { continue };
        titles.insert(lang.into(), json!(edition.title));
        excerpts.insert(lang.into(), excerpt(&edition.passages[0]));
        let transcript = normalized(
            &edition
                .passages
                .iter()
                .map(|p| p.text.as_str())
                .collect::<Vec<_>>()
                .join(" "),
        );
        let proof = &evidence["editions"][lang];
        let narrations = std::iter::once((edition.audio.as_str(), edition.duration, proof)).chain(
            edition.narrations.iter().map(|n| {
                (
                    n.audio.as_str(),
                    n.duration,
                    &proof["narrations"][n.id.as_str()],
                )
            }),
        );
        for (audio, duration, proof) in narrations {
            let bytes = files
                .get(audio)
                .with_context(|| format!("Missing required package file: {audio}"))?;
            ensure!(
                proof["audioSha256"] == hash(bytes)
                    && normalized(proof["transcript"].as_str().unwrap_or_default()) == transcript,
                "Narration evidence does not match edition"
            );
            validate_audio(bytes, duration)?;
        }
    }

    let checksum = hash(bytes);
    let publication = Publication {
        object: format!("packages/{}/v{}/{checksum}.bookpack", book.id, book.version),
        sha256: checksum,
        size: bytes.len() as u64,
    };
    let cover = files
        .remove(&book.cover)
        .filter(|bytes| bytes.len() <= 8 * 1024 * 1024)
        .and_then(|bytes| {
            let kind = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                "image/png"
            } else if bytes.starts_with(b"\xff\xd8\xff") {
                "image/jpeg"
            } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
                "image/webp"
            } else {
                return None;
            };
            Some((kind, bytes))
        });
    let mut metadata = json!({"titles": titles, "author": book.author});
    if let Some(classification) = book.classification {
        metadata["classification"] = serde_json::to_value(classification)?;
    }
    Ok(Validated {
        publication,
        id: book.id,
        version: book.version,
        metadata,
        excerpts: Value::Object(excerpts),
        cover,
    })
}
