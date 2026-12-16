use std::cmp::Ordering;
use std::collections::HashSet;

use serde_json::{json, Map, Value};

pub const MAX_QUERY_BYTES: usize = 2048;
pub const MAX_QUERY_TERMS: usize = 64;
pub const MAX_K: usize = 50;
pub const DEFAULT_K: usize = 5;

pub const OPEN_CACHE_LICENSES: &[&str] = &[
    "MIT",
    "Apache-2.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "ISC",
    "CC0-1.0",
    "CC-BY-4.0",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShelfChunk {
    pub id: &'static str,
    pub title: &'static str,
    pub text: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShelfPack {
    pub id: &'static str,
    pub license: &'static str,
    pub chunks: &'static [ShelfChunk],
}

pub const BUILTIN_PACKS: &[ShelfPack] = &[
    ShelfPack {
        id: "molecullage-studio",
        license: "MIT",
        chunks: &[
            ShelfChunk {
                id: "ms-1",
                title: "Camera scale frames",
                text: "Camera-relative coordinates keep deep zoom continuous across nanometre and millimetre frames.",
            },
            ShelfChunk {
                id: "ms-2",
                title: "Lens role contract",
                text: "Shipped lenses journal and cinematic style all 12 roles with WCAG contrast checks.",
            },
            ShelfChunk {
                id: "ms-3",
                title: "Anti-overplating grammar",
                text: "Rules 39 to 56 enforce zero nested boxes (overplate = 0) and at most 5 tint groups.",
            },
            ShelfChunk {
                id: "ms-4",
                title: "Cycles bake bridge",
                text: "Export world to glTF and render deterministic Cycles frames keyed by SHA-256.",
            },
            ShelfChunk {
                id: "ms-5",
                title: "Raster rebuild pipeline",
                text: "Trace regions with VTracer, assemble vector objects, and score overlay MAD and edge IoU.",
            },
        ],
    },
    ShelfPack {
        id: "language-docs",
        license: "CC-BY-4.0",
        chunks: &[
            ShelfChunk {
                id: "ld-1",
                title: "Node test runner",
                text: "Use node --test for zero-dependency ESM unit tests and assertions.",
            },
            ShelfChunk {
                id: "ld-2",
                title: "TypeScript strict mode",
                text: "Run tsc --noEmit with strict null checks and erasable syntax.",
            },
            ShelfChunk {
                id: "ld-3",
                title: "Python isolated unittest",
                text: "Run py -3 -I -m unittest discover to isolate tests from user site-packages.",
            },
            ShelfChunk {
                id: "ld-4",
                title: "RFC 6901 JSON Pointer",
                text: "Decode ~1 as slash and ~0 as tilde when addressing nested document paths.",
            },
            ShelfChunk {
                id: "ld-5",
                title: "Web Crypto SHA-256",
                text: "Compute deterministic SHA-256 digests across browser and Node runtimes.",
            },
        ],
    },
    ShelfPack {
        id: "library-docs",
        license: "MIT",
        chunks: &[
            ShelfChunk {
                id: "lib-1",
                title: "Three.js InstancedMesh",
                text: "Draw thousands of repeated buffer spheres and nanoparticles with InstancedMesh.",
            },
            ShelfChunk {
                id: "lib-2",
                title: "Three.js PhysicalMaterial",
                text: "Configure transmission, ior, roughness and attenuation for polypropylene and water.",
            },
            ShelfChunk {
                id: "lib-3",
                title: "ChimeraX command script",
                text: "Export molecular cartoons, active-site sticks and pseudobond distance cylinders to GLB.",
            },
            ShelfChunk {
                id: "lib-4",
                title: "Playwright headless WebGL",
                text: "Launch Chromium with software WebGL 2 for deterministic frame capture and layout checks.",
            },
            ShelfChunk {
                id: "lib-5",
                title: "FFmpeg libx264 muxing",
                text: "Encode PNG frames to yuv420p MP4 and mux WAV narration with AAC audio.",
            },
        ],
    },
    ShelfPack {
        id: "specifications",
        license: "CC0-1.0",
        chunks: &[
            ShelfChunk {
                id: "spec-1",
                title: "Tree-HoH likelihood ratio",
                text: "Update branch log-odds by log(s / (1 - e)) on pass and log((1 - s) / e) on fail.",
            },
            ShelfChunk {
                id: "spec-2",
                title: "Sequential Halving",
                text: "Prune low-scoring branches at fixed budget rungs with halving factor eta = 3.",
            },
            ShelfChunk {
                id: "spec-3",
                title: "Paired bootstrap gate",
                text: "Accept a patch only when paired bootstrap lower confidence bound is non-negative.",
            },
            ShelfChunk {
                id: "spec-4",
                title: "ASD-STE100 plain prose",
                text: "Write active-voice sentences without refused promotional words or contrasting X not Y pairs.",
            },
            ShelfChunk {
                id: "spec-5",
                title: "Brier calibration score",
                text: "Measure probability forecast accuracy by mean squared error between predicted p and outcome.",
            },
        ],
    },
];

pub fn is_open_cache_license(license: &str) -> bool {
    let normalized = license.trim();
    OPEN_CACHE_LICENSES
        .iter()
        .any(|allowed| normalized.eq_ignore_ascii_case(allowed))
}

pub fn search(args: &Map<String, Value>) -> Result<Value, String> {
    search_packs(BUILTIN_PACKS, args)
}

pub fn search_packs(packs: &[ShelfPack], args: &Map<String, Value>) -> Result<Value, String> {
    for key in args.keys() {
        match key.as_str() {
            "query" | "k" | "limit" => {}
            other => return Err(format!("unknown shelf search argument: {other}")),
        }
    }

    let query = args
        .get("query")
        .and_then(Value::as_str)
        .ok_or_else(|| "'query' is required and must be a string".to_string())?;

    if query.chars().count() > MAX_QUERY_BYTES {
        return Err(format!(
            "query length {} exceeds MAX_QUERY_BYTES ({})",
            query.chars().count(),
            MAX_QUERY_BYTES
        ));
    }
    if query.trim().is_empty() {
        return Err("'query' must be a non-empty string".to_string());
    }

    let k_value = args
        .get("k")
        .filter(|value| !value.is_null())
        .or_else(|| args.get("limit").filter(|value| !value.is_null()));
    let k = match k_value {
        None => DEFAULT_K,
        Some(v) => {
            let raw = v
                .as_u64()
                .ok_or_else(|| format!("'k' must be an integer in 1..={MAX_K}"))?;
            let parsed = usize::try_from(raw)
                .map_err(|_| format!("'k' must be an integer in 1..={MAX_K}"))?;
            if parsed == 0 || parsed > MAX_K {
                return Err(format!("'k' must be an integer in 1..={MAX_K}"));
            }
            parsed
        }
    };

    let terms = tokenize_query(query);
    if terms.is_empty() {
        return Err("'query' must contain at least one search term".to_string());
    }
    if terms.len() > MAX_QUERY_TERMS {
        return Err(format!(
            "query has {} terms, exceeding MAX_QUERY_TERMS ({MAX_QUERY_TERMS})",
            terms.len()
        ));
    }

    struct ScoredHit<'a> {
        score: usize,
        chunk_id: &'a str,
        pack_id: &'a str,
        title: &'a str,
        license: &'a str,
        text: Option<&'a str>,
        full_text_cached: bool,
    }

    let mut hits: Vec<ScoredHit<'_>> = Vec::new();

    for pack in packs {
        let full_text_cached = is_open_cache_license(pack.license);
        for chunk in pack.chunks {
            let id_lower = chunk.id.to_lowercase();
            let title_lower = chunk.title.to_lowercase();
            let cacheable_text_lower = if full_text_cached {
                chunk.text.to_lowercase()
            } else {
                String::new()
            };
            let id_words = word_set(&id_lower);
            let title_words = word_set(&title_lower);
            let text_words = if full_text_cached {
                word_set(&cacheable_text_lower)
            } else {
                HashSet::new()
            };

            let mut score: usize = 0;
            for term in &terms {
                let short = term.chars().count() <= 2;
                let in_title = if short {
                    title_words.contains(term.as_str())
                } else {
                    title_lower.contains(term.as_str())
                };
                let in_id = if short {
                    id_words.contains(term.as_str())
                } else {
                    id_lower.contains(term.as_str())
                };
                let in_text = if !full_text_cached {
                    false
                } else if short {
                    text_words.contains(term.as_str())
                } else {
                    cacheable_text_lower.contains(term.as_str())
                };

                if in_id || in_title || in_text {
                    score += 1;
                }
                if in_title {
                    score += 2;
                }
            }

            if score > 0 {
                hits.push(ScoredHit {
                    score,
                    chunk_id: chunk.id,
                    pack_id: pack.id,
                    title: chunk.title,
                    license: pack.license,
                    text: if full_text_cached { Some(chunk.text) } else { None },
                    full_text_cached,
                });
            }
        }
    }

    hits.sort_by(|a, b| match b.score.cmp(&a.score) {
        Ordering::Equal => a.chunk_id.cmp(b.chunk_id),
        other => other,
    });
    hits.truncate(k);

    let json_hits: Vec<Value> = hits
        .into_iter()
        .map(|h| {
            json!({
                "score": h.score,
                "chunkId": h.chunk_id,
                "packId": h.pack_id,
                "title": h.title,
                "license": h.license,
                "text": h.text,
                "fullTextCached": h.full_text_cached,
            })
        })
        .collect();

    Ok(json!({
        "ok": true,
        "count": json_hits.len(),
        "hits": json_hits,
    }))
}

fn word_set(lower: &str) -> HashSet<String> {
    lower
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|part| !part.is_empty())
        .map(ToString::to_string)
        .collect()
}

fn tokenize_query(query: &str) -> Vec<String> {
    let normalized: String = query
        .to_lowercase()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' {
                c
            } else {
                ' '
            }
        })
        .collect();

    let mut seen = HashSet::new();
    let mut terms = Vec::new();
    for raw in normalized.split_whitespace() {
        let trimmed = raw.trim_matches('-');
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            terms.push(trimmed.to_string());
        }
    }
    terms
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obj(val: Value) -> Map<String, Value> {
        val.as_object().expect("expected JSON object").clone()
    }

    #[test]
    fn builtin_packs_have_four_packs_and_twenty_chunks() {
        assert_eq!(BUILTIN_PACKS.len(), 4);
        let total_chunks: usize = BUILTIN_PACKS.iter().map(|p| p.chunks.len()).sum();
        assert_eq!(total_chunks, 20);
        for pack in BUILTIN_PACKS {
            assert_eq!(pack.chunks.len(), 5);
            assert!(is_open_cache_license(pack.license));
        }
    }

    #[test]
    fn recall_at_5_benchmark_meets_threshold() {
        let benchmark: &[(&str, &str)] = &[
            ("camera-relative deep zoom nanometre frames", "ms-1"),
            ("journal cinematic 12 roles contrast", "ms-2"),
            ("anti-overplating zero nested boxes overplate", "ms-3"),
            ("Cycles glTF baked frames SHA-256", "ms-4"),
            ("VTracer raster rebuild MAD edge IoU", "ms-5"),
            ("node --test ESM unit tests", "ld-1"),
            ("tsc --noEmit strict TypeScript", "ld-2"),
            ("py -3 -I unittest isolated Python", "ld-3"),
            ("RFC 6901 JSON Pointer ~1 ~0", "ld-4"),
            ("SHA-256 digest browser Node", "ld-5"),
            ("Three.js InstancedMesh nanoparticles spheres", "lib-1"),
            ("PhysicalMaterial transmission ior polypropylene", "lib-2"),
            ("ChimeraX cartoon sticks pseudobond GLB", "lib-3"),
            ("Playwright headless Chromium software WebGL", "lib-4"),
            ("FFmpeg libx264 yuv420p AAC mux", "lib-5"),
            ("Tree-HoH likelihood ratio log-odds", "spec-1"),
            ("Sequential Halving eta = 3 budget rungs", "spec-2"),
            ("paired bootstrap lower confidence bound patch gate", "spec-3"),
            ("ASD-STE100 refused promotional words", "spec-4"),
            ("Brier calibration mean squared error forecast", "spec-5"),
        ];

        assert_eq!(benchmark.len(), 20);
        let mut hits_in_top_5 = 0usize;

        for (query, expected_chunk_id) in benchmark {
            let res = search(&obj(json!({ "query": query, "k": 5 }))).unwrap();
            assert_eq!(res["ok"], true);
            let hits = res["hits"].as_array().unwrap();
            let found = hits
                .iter()
                .any(|h| h["chunkId"].as_str() == Some(*expected_chunk_id));
            if found {
                hits_in_top_5 += 1;
            }
        }

        let recall_at_5 = hits_in_top_5 as f64 / benchmark.len() as f64;
        assert!(
            recall_at_5 >= 0.8,
            "recall@5 was {recall_at_5} ({hits_in_top_5}/20)"
        );
    }

    #[test]
    fn open_license_caching_policy() {
        for lic in OPEN_CACHE_LICENSES {
            assert!(is_open_cache_license(lic));
        }
        assert!(!is_open_cache_license("Proprietary"));
        assert!(!is_open_cache_license("GPL-3.0-only"));

        let custom_packs = [
            ShelfPack {
                id: "open-pack",
                license: "Apache-2.0",
                chunks: &[ShelfChunk {
                    id: "open-1",
                    title: "Open Entry",
                    text: "Contains secretword inside cached body.",
                }],
            },
            ShelfPack {
                id: "closed-pack",
                license: "Proprietary",
                chunks: &[ShelfChunk {
                    id: "closed-1",
                    title: "Closed Entry",
                    text: "Contains secretword inside uncached proprietary body.",
                }],
            },
        ];

        let res = search_packs(&custom_packs, &obj(json!({ "query": "secretword", "k": 5 }))).unwrap();
        let hits = res["hits"].as_array().unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["chunkId"], "open-1");
        assert_eq!(hits[0]["fullTextCached"], true);

        let title_hit = search_packs(&custom_packs, &obj(json!({ "query": "closed", "k": 5 }))).unwrap();
        let title_hits = title_hit["hits"].as_array().unwrap();
        assert_eq!(title_hits.len(), 1);
        assert_eq!(title_hits[0]["chunkId"], "closed-1");
        assert_eq!(title_hits[0]["fullTextCached"], false);
    }

    #[test]
    fn body_queries_and_short_tokens_rank_correctly() {
        for (query, expected) in [
            ("log(s / (1 - e))", "spec-1"),
            ("~1 ~0", "ld-4"),
            ("predicted p and outcome", "spec-5"),
        ] {
            let res = search(&obj(json!({ "query": query, "k": 5 }))).unwrap();
            let hits = res["hits"].as_array().unwrap();
            assert!(
                hits.iter().any(|hit| hit["chunkId"].as_str() == Some(expected)),
                "query {query} did not surface {expected}: {hits:?}"
            );
        }
    }

    #[test]
    fn empty_and_invalid_query_errors() {
        assert!(search(&obj(json!({ "query": "" }))).is_err());
        assert!(search(&obj(json!({ "query": "   \t\n  " }))).is_err());
        assert!(search(&obj(json!({}))).is_err());
        assert!(search(&obj(json!({ "query": "x".repeat(MAX_QUERY_BYTES + 1) }))).is_err());
        assert!(search(&obj(json!({ "query": "rust", "k": 0 }))).is_err());
        assert!(search(&obj(json!({ "query": "rust", "k": 51 }))).is_err());
        assert!(search(&obj(json!({ "query": "rust", "unknown": true }))).is_err());
    }
}