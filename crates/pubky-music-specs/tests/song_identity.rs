//! Canonical song address and `ext.music.source` version-pin vectors (`tests/vectors/song-identity-v1.json`).

use pubky_music_specs::ext::{item_source, set_item_source};
use pubky_music_specs::{canonical_song_uri, review, MusicPost, MusicSource, Root, ValidationCtx};
use pubky_social_specs::traits::Validatable;
use pubky_social_specs::{PubkySocialCollectionContent, PubkySocialCollectionItem};

fn vectors() -> serde_json::Value {
    let raw = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/vectors/song-identity-v1.json"
    ))
    .unwrap();
    serde_json::from_str(&raw).unwrap()
}

#[test]
fn song_identity_vectors() {
    let v = vectors();
    let ctx = ValidationCtx { root: Root::Pub };
    let mut items = Vec::new();

    for case in v["addresses"].as_array().unwrap() {
        let about = case["about"].as_str().unwrap();
        let recs: Vec<String> = serde_json::from_value(case["recordings"].clone()).unwrap();
        let isrc = case["isrc"].as_str();
        let input_uri = case["input_uri"].as_str().unwrap();
        let expected_uri = case["expected_uri"].as_str().unwrap();

        let chosen = canonical_song_uri(&recs, isrc, input_uri);
        assert_eq!(chosen, expected_uri, "{about}");

        // A `music` post (review) embeds the chosen canonical URI and validates cleanly.
        let post: MusicPost = review(8, None, chosen.clone());
        let bytes = serde_json::to_vec(&post).unwrap();
        <MusicPost as Validatable>::try_from(&bytes, "0035Y0C10FNRP", &ctx)
            .unwrap_or_else(|e| panic!("{about}: post validate: {e}"));

        // A social collection item holds the canonical URI plus `ext.music.source` when promoted.
        let mut item = PubkySocialCollectionItem::new(chosen, None);
        let expected_src: Option<MusicSource> =
            serde_json::from_value(case["expected_source"].clone()).unwrap();
        set_item_source(&mut item, expected_src.as_ref());
        assert_eq!(item_source(&item, &ctx, None), expected_src, "{about}");
        items.push(item);
    }

    let collection: PubkySocialCollectionContent = serde_json::from_value(serde_json::json!({
        "name": "Canonical Mix",
        "items": items
    }))
    .unwrap();
    let encoded = serde_json::to_vec(&collection).unwrap();
    let decoded: PubkySocialCollectionContent = serde_json::from_slice(&encoded).unwrap();
    assert_eq!(decoded.items.len(), v["addresses"].as_array().unwrap().len());
    assert_eq!(
        item_source(&decoded.items[0], &ctx, None),
        Some(MusicSource::new("tidal", "https://tidal.com/track/101"))
    );
}
