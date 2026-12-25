//! The node's objects as pubky-social-specs v1 objects (ADR 0014).
//!
//! The node keeps its working copy in its own shape ([`MusicContent`], [`Bookmark`](crate::Bookmark)); this module
//! converts at the homeserver boundary, both ways:
//!
//! | Node object | v1 object | Path |
//! | :-- | :-- | :-- |
//! | [`Playlist`] (a collection: songs, albums, artists, posts) | social `collection` with its `layout` | `/{root}/social/v1/posts/{id}/{editId}.json` |
//! | [`Review`] with a rating | music `review` (rating 1–10) | `/{root}/music/v1/posts/…` |
//! | [`Review`] without a rating | social `note` embedding the music URL | `/{root}/social/v1/posts/…` |
//! | [`Activity`] | music `listen` | `/{root}/music/v1/posts/…` (the listen history setting picks the root) |
//! | [`Bookmark`](crate::Bookmark) | social `bookmark` | `/priv/social/v1/bookmarks/{filename}.json` |
//! | a tag (library `tags` row) | social `tag` (id = hash of `uri:label`) | `/pub/social/v1/tags/{id}.json` |
//!
//! The local id (a timestamp id of the creation time) is the v1 post id, so a migrated object
//! keeps its identity. Creation writes `editId == id`; every later write is a new version above
//! the newest one on the homeserver, and readers take the newest.

use crate::ids;
use crate::schemas::{
    item_uri, Activity, ActivitySource, ItemKind, ItemSource, MusicContent, Playlist, PlaylistItem, Review,
    LAYOUTS,
};
use pm_model::MusicUri;
use pubky_music_specs::ext;
use pubky_music_specs::{MusicPost, MusicPostKind, MusicSource, MUSIC_NAMESPACE};
use pubky_social_specs::traits::{HasIdPath, HashId, Validatable};
use pubky_social_specs::{
    bookmark_target, create_bookmark, namespace_path, validate_timestamp_id_format, PubkySocialBookmark,
    PubkySocialCollectionContent, PubkySocialCollectionItem, PubkySocialCollectionLayout, PubkySocialPost,
    PubkySocialPostKind, PubkySocialTag, VALIDATION_LIMITS,
};
use std::collections::BTreeMap;

pub use pubky_social_specs::{PubkyId, Root, SOCIAL_NAMESPACE};

/// The most songs a playlist can have and still be a v1 collection.
pub const COLLECTION_MAX_ITEMS: usize = VALIDATION_LIMITS.collection_items_max_count;

/// `/{root}/{namespace}/v1/posts/`.
pub fn posts_dir(root: Root, namespace: &str) -> String {
    namespace_path(root, namespace, "posts/")
}

/// `/priv/social/v1/bookmarks/`.
pub fn bookmarks_dir() -> String {
    namespace_path(Root::Priv, SOCIAL_NAMESPACE, "bookmarks/")
}

/// Microseconds of a timestamp id, `None` when it is not one.
pub fn micros_of(id: &str) -> Option<i64> {
    validate_timestamp_id_format(id).ok()
}

/// `(id, editId)` of a version path `…/posts/{id}/{editId}[-{slug}].json`.
pub fn parse_version(path: &str) -> Option<(String, String)> {
    let mut parts = path.trim_end_matches('/').rsplit('/');
    let leaf = parts.next()?.strip_suffix(".json")?;
    let id = parts.next()?;
    if parts.next()? != "posts" {
        return None;
    }
    let edit_id = leaf.split('-').next()?;
    micros_of(id)?;
    micros_of(edit_id)?;
    Some((id.to_string(), edit_id.to_string()))
}

/// Filename of the private deletion mark inside a deleted collection's folder.
pub const DELETED_FILE: &str = "deleted.json";

/// Private deletion mark path (`/priv/social/v1/posts/{id}/deleted.json`) written when a collection
/// is deleted so other devices drop it rather than re-uploading it.
pub fn deleted_mark_path(id: &str) -> String {
    format!("{}{id}/{DELETED_FILE}", posts_dir(Root::Priv, SOCIAL_NAMESPACE))
}

/// Post id if `path` is a private collection deletion mark (`/priv/social/v1/posts/{id}/deleted.json`).
pub fn deleted_mark_id(path: &str) -> Option<String> {
    let prefix = posts_dir(Root::Priv, SOCIAL_NAMESPACE);
    let rest = path.strip_prefix(&prefix)?;
    let id = rest.strip_suffix(&format!("/{DELETED_FILE}"))?;
    (!id.contains('/') && micros_of(id).is_some()).then(|| id.to_string())
}

/// Collect every collection id that has a private deletion mark in `paths`.
pub fn deleted_marks(paths: impl IntoIterator<Item = String>) -> std::collections::HashSet<String> {
    paths.into_iter().filter_map(|p| deleted_mark_id(&p)).collect()
}

/// The newest version of one post on the homeserver.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Head {
    pub edit_id: String,
    pub path: String,
    /// Every version path of the post, for a delete.
    pub versions: Vec<String>,
}

impl Head {
    /// Microseconds of the newest edit.
    pub fn edited_micros(&self) -> i64 {
        micros_of(&self.edit_id).unwrap_or(0)
    }
}

/// Group version paths by post id, newest version first wins (bytewise order of the editId, which
/// is time order for timestamp ids).
pub fn heads(paths: impl IntoIterator<Item = String>) -> BTreeMap<String, Head> {
    let mut out: BTreeMap<String, Head> = BTreeMap::new();
    for path in paths {
        let Some((id, edit_id)) = parse_version(&path) else {
            continue;
        };
        let head = out.entry(id).or_insert_with(|| Head {
            edit_id: String::new(),
            path: String::new(),
            versions: Vec::new(),
        });
        if edit_id.as_bytes() > head.edit_id.as_bytes() {
            head.edit_id = edit_id;
            head.path = path.clone();
        }
        head.versions.push(path);
    }
    for head in out.values_mut() {
        head.versions.sort();
    }
    out
}

/// Why a node object has no v1 form.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum NotV1 {
    #[error("{0}")]
    Invalid(String),
}

/// Long playlists (owner, 2026-10-21: "make collections but remove the limit"): a playlist is a
/// v1 collection however long it is. pubky-social-specs caps a collection at
/// [`COLLECTION_MAX_ITEMS`] items and its content at `collection_content_max_length`; a longer one
/// is checked as consecutive parts that each fit, so every rule but the size still applies (item
/// references, `ext`, the envelope). `None` when the post is not an oversized collection.
fn size_parts(post: &PubkySocialPost) -> Option<Vec<PubkySocialPost>> {
    if post.kind != PubkySocialPostKind::Collection {
        return None;
    }
    let cap = VALIDATION_LIMITS.collection_content_max_length;
    if post.content.chars().count() <= cap
        && serde_json::from_str::<PubkySocialCollectionContent>(&post.content)
            .is_ok_and(|c| c.items.len() <= COLLECTION_MAX_ITEMS)
    {
        return None;
    }
    let content: PubkySocialCollectionContent = serde_json::from_str(&post.content).ok()?;
    let mut parts = Vec::new();
    let mut start = 0;
    while start < content.items.len() {
        let mut take = COLLECTION_MAX_ITEMS;
        loop {
            let end = (start + take).min(content.items.len());
            let mut part = content.clone();
            part.items = content.items[start..end].to_vec();
            let json = serde_json::to_string(&part).ok()?;
            if json.chars().count() <= cap || take == 1 {
                let mut p = post.clone();
                p.content = json;
                parts.push(p);
                start = end;
                break;
            }
            take /= 2;
        }
    }
    Some(parts)
}

/// Whether this collection is longer than pubky-social-specs alone allows.
pub fn is_oversized(post: &PubkySocialPost) -> bool {
    size_parts(post).is_some()
}

/// The spec's validation and reference checks, with the collection size cap lifted
/// (a longer collection is checked in parts that each fit).
pub fn validate_social(post: &PubkySocialPost, id: &str, root: Root, owner: &PubkyId) -> Result<(), String> {
    let ctx = pubky_social_specs::ValidationCtx { root };
    for p in size_parts(post).unwrap_or_else(|| vec![post.clone()]) {
        p.validate(Some(id), &ctx)?;
        p.check_references(&ctx, Some(owner))?;
    }
    Ok(())
}

/// Publish one version of a private social post: `(public path, body)`. pubky-social-specs
/// `plan_publish`, or for an oversized playlist the same leaf under `/pub/` after the lifted
/// checks (music collections carry no private media to copy).
pub fn publish_plan(
    post: &PubkySocialPost,
    id: &str,
    edit_id: &str,
    owner: &PubkyId,
) -> Result<(String, serde_json::Value), String> {
    if is_oversized(post) {
        validate_social(post, id, Root::Pub, owner)?;
        let body = serde_json::to_value(post).map_err(|e| e.to_string())?;
        return Ok((
            PubkySocialPost::create_path_in(Root::Pub, id, edit_id, None),
            body,
        ));
    }
    let plan = pubky_social_specs::plan_publish(id, edit_id, post, None, owner)?;
    let body = serde_json::from_str(&plan.rewritten_post_json).map_err(|e| e.to_string())?;
    Ok((plan.dest_path, body))
}

/// A node object as the v1 post it is written as.
#[derive(Debug, Clone, PartialEq)]
pub enum V1Post {
    Social(PubkySocialPost),
    Music(MusicPost),
}

impl V1Post {
    pub fn namespace(&self) -> &'static str {
        match self {
            V1Post::Social(_) => SOCIAL_NAMESPACE,
            V1Post::Music(_) => MUSIC_NAMESPACE,
        }
    }

    /// The path to write for post `id`: creation (`editId == id`) when the homeserver has no
    /// version yet, else a new version above `head`. Validates the post with the owner in scope.
    pub fn version_path(
        &self,
        id: &str,
        head: Option<&str>,
        root: Root,
        owner: &PubkyId,
    ) -> Result<String, String> {
        let ctx = pubky_social_specs::ValidationCtx { root };
        match (self, head) {
            (V1Post::Social(p), Some(head)) => match size_parts(p) {
                // The edit id is minted from the first part (it only has to sort above the head)
                Some(parts) => {
                    validate_social(p, id, root, owner)?;
                    Ok(parts[0].edit_version(id, head, root, owner, None)?.path)
                }
                None => Ok(p.edit_version(id, head, root, owner, None)?.path),
            },
            (V1Post::Music(p), Some(head)) => {
                Ok(pubky_music_specs::edit_version(p, id, head, root, owner)?.path)
            }
            (V1Post::Social(p), None) => {
                validate_social(p, id, root, owner)?;
                Ok(PubkySocialPost::create_path_in(root, id, id, None))
            }
            (V1Post::Music(p), None) => {
                p.validate(Some(id), &ctx)?;
                p.check_references(&ctx, Some(owner))?;
                Ok(MusicPost::version_path(MUSIC_NAMESPACE, root, id, id, None))
            }
        }
    }

    pub fn to_json(&self) -> serde_json::Value {
        match self {
            V1Post::Social(p) => serde_json::to_value(p),
            V1Post::Music(p) => serde_json::to_value(p),
        }
        .expect("a post always serializes")
    }
}

/// The v1 form of a node object.
pub fn to_v1(content: &MusicContent) -> Result<V1Post, NotV1> {
    match content {
        MusicContent::Playlist(p) => playlist_to_collection(p).map(V1Post::Social),
        MusicContent::Review(r) => Ok(review_to_v1(r)),
        MusicContent::Activity(a) => Ok(V1Post::Music(activity_to_listen(a))),
    }
}

fn playlist_to_collection(p: &Playlist) -> Result<PubkySocialPost, NotV1> {
    let items = p
        .items
        .iter()
        .map(|it| {
            let mut item = PubkySocialCollectionItem::new(it.uri.clone(), None);
            ext::set_item_added_at(&mut item, it.added_at);
            if let Some(src) = &it.source {
                let source = MusicSource {
                    service: src.service.clone(),
                    uri: src.uri.clone(),
                    extra: Default::default(),
                };
                ext::set_item_source(&mut item, Some(&source));
            }
            item
        })
        .collect();
    let layout = p
        .layout
        .clone()
        .map(PubkySocialCollectionLayout::from)
        .filter(PubkySocialCollectionLayout::is_known)
        .unwrap_or(PubkySocialCollectionLayout::List);
    let mut post = PubkySocialPost::new_collection(
        p.name.clone(),
        p.description.clone(),
        items,
        p.image.clone(),
        Some(layout),
    );
    let order = p.source_order.as_ref().filter(|o| !o.is_empty());
    if order.is_some() || p.original.is_some() {
        let mut content: PubkySocialCollectionContent =
            serde_json::from_str(&post.content).expect("the collection was just written");
        if let Some(order) = order {
            ext::set_source_order(&mut content, order);
        }
        ext::set_original(&mut content, p.original.as_deref());
        post.content = serde_json::to_string(&content).expect("a collection serializes");
    }
    Ok(post)
}

fn review_to_v1(r: &Review) -> V1Post {
    match r.rating {
        Some(rating) => V1Post::Music(pubky_music_specs::review(
            rating,
            Some(r.text.clone()),
            r.target_uri.clone(),
        )),
        None => V1Post::Social(PubkySocialPost::new(
            r.text.clone(),
            PubkySocialPostKind::Note,
            None,
            Some(r.target_uri.clone()),
            Vec::new(),
        )),
    }
}

fn activity_to_listen(a: &Activity) -> MusicPost {
    let source = match &a.source_kind {
        ActivitySource::Local => Some(MusicSource::service("library")),
        ActivitySource::Roon => Some(MusicSource::service("roon")),
        ActivitySource::Service { name } => {
            // The spec's spelling (`apple-music`, never `Apple_Music`)
            pubky_music_specs::service_name(name).map(MusicSource::service)
        }
        ActivitySource::Unknown => None,
    };
    pubky_music_specs::listen(
        a.played_at,
        a.duration_ms.and_then(|d| i64::try_from(d).ok()),
        source,
        a.uri.clone(),
    )
}

/// Is this a music collection? It is when it or one of its items carries `ext.music` (the node
/// writes `added_at` on every item), when one of its items is a canonical music URL (a playlist
/// another client made, maybe with posts in it), or when it is empty (a new one, still to fill).
/// A collection of links or posts only is someone's reading list: not music.
pub fn is_music_collection(content: &PubkySocialCollectionContent) -> bool {
    let has_music_ext = |extra: &serde_json::Map<String, serde_json::Value>| {
        extra.get(ext::EXT).and_then(|e| e.get(ext::MUSIC)).is_some()
    };
    content.items.is_empty()
        || has_music_ext(&content.extra)
        || content.items.iter().any(|i| has_music_ext(&i.extra))
        || content.items.iter().any(|i| MusicUri::parse(&i.uri).is_ok())
}

/// Does this collection hold music: is one of its items a song, album, artist or playlist link?
/// `content` is the post's content as Nexus answers it. Unlike [`is_music_collection`], an empty
/// one doesn't count: there is nothing in it to show to others.
pub fn holds_music(content: &str) -> bool {
    serde_json::from_str::<PubkySocialCollectionContent>(content)
        .is_ok_and(|c| c.items.iter().any(|i| MusicUri::parse(&i.uri).is_ok()))
}

/// Someone's public playlist, read from the bytes of one version of a social post: it must
/// pass the spec's public-root validation (with its author in scope), be a music collection,
/// and fit the node's own playlist rules. Anything else is `None`: other people's data is
/// hostile input.
pub fn read_public_playlist(bytes: &[u8], id: &str, edit_id: &str, owner: &PubkyId) -> Option<Playlist> {
    let post: PubkySocialPost = serde_json::from_slice(bytes).ok()?;
    validate_social(&post, id, Root::Pub, owner).ok()?;
    let MusicContent::Playlist(p) = from_social(&post, id, edit_id)? else {
        return None;
    };
    let p = <Playlist as crate::schemas::Validatable>::sanitize(p);
    crate::schemas::Validatable::validate(&p, Some(id)).ok()?;
    Some(p)
}

/// Whether `bytes` parses as a valid social post that is NOT a music collection (e.g. a note
/// or link-only list), as opposed to a collection that this node version couldn't decode (`s M6`).
pub fn is_other_social_post_kind(bytes: &[u8]) -> bool {
    let Ok(post) = serde_json::from_slice::<PubkySocialPost>(bytes) else {
        return false;
    };
    if post.kind != PubkySocialPostKind::Collection {
        return true;
    }
    serde_json::from_str::<PubkySocialCollectionContent>(&post.content)
        .is_ok_and(|c| !is_music_collection(&c))
}

/// Read back the user's own stored playlist from a private or public social v1 post body.
pub fn read_own_playlist(bytes: &[u8], id: &str, edit_id: &str) -> Option<Playlist> {
    let post: PubkySocialPost = serde_json::from_slice(bytes).ok()?;
    let MusicContent::Playlist(p) = from_social(&post, id, edit_id)? else {
        return None;
    };
    Some(<Playlist as crate::schemas::Validatable>::sanitize(p))
}

/// A node object read back from a v1 social post (`id` and `edit_id` from its path): a playlist
/// from a music collection, a text review from a note that embeds a music URL. `None` for
/// anything else, or anything that does not validate.
pub fn from_social(post: &PubkySocialPost, id: &str, edit_id: &str) -> Option<MusicContent> {
    let created_at = micros_of(id)?;
    match post.kind {
        PubkySocialPostKind::Collection => {
            let content: PubkySocialCollectionContent = serde_json::from_str(&post.content).ok()?;
            if !is_music_collection(&content) {
                return None;
            }
            // Music URLs and public posts; any other link is not something the node can show
            let items = content
                .items
                .iter()
                .filter_map(|it| {
                    let uri = item_uri(&it.uri).ok()?;
                    let added_at = ext::item_added_at(it).unwrap_or(created_at);
                    let source =
                        ext::item_source(it, &pubky_social_specs::ValidationCtx { root: Root::Priv }, None)
                            .map(|s| ItemSource {
                                service: s.service,
                                uri: s.uri,
                            });
                    Some(PlaylistItem {
                        uri,
                        added_at,
                        source,
                    })
                })
                .collect();
            let order = ext::source_order(&content);
            let original = ext::original(&content, &pubky_social_specs::PUB_CTX);
            let layout = content
                .layout
                .as_ref()
                .map(|l| l.wire_name().to_string())
                .filter(|l| LAYOUTS.contains(&l.as_str()));
            Some(MusicContent::Playlist(Playlist {
                name: content.name,
                description: content.description,
                image: content.cover_image,
                items,
                created_at,
                updated_at: micros_of(edit_id)?.max(created_at),
                source_order: Some(order).filter(|o| !o.is_empty()),
                layout,
                original,
            }))
        }
        PubkySocialPostKind::Note => {
            let target = MusicUri::parse(post.embed.as_deref()?).ok()?;
            let text = post.content.trim();
            if text.is_empty() {
                return None;
            }
            Some(MusicContent::Review(Review {
                target_uri: target.to_url(),
                rating: None,
                text: text.to_string(),
                created_at,
            }))
        }
        _ => None,
    }
}

/// A node object read back from a music post: a review from a `review`, a play from a `listen`.
pub fn from_music(post: &MusicPost, id: &str) -> Option<MusicContent> {
    if post.kind == MusicPostKind::Listen {
        return listen_to_activity(post);
    }
    if post.kind != MusicPostKind::Review {
        return None;
    }
    let review = pubky_music_specs::read_review(post).ok()?;
    let target = MusicUri::parse(post.embed.as_deref()?).ok()?;
    Some(MusicContent::Review(Review {
        target_uri: target.to_url(),
        rating: Some(review.rating),
        text: review.text.unwrap_or_default(),
        created_at: micros_of(id)?,
    }))
}

/// A play read back from a `listen` post (the node's id is the post id, its time the play time).
fn listen_to_activity(post: &MusicPost) -> Option<MusicContent> {
    let listen = pubky_music_specs::read_listen(post).ok()?;
    let target = MusicUri::parse(post.embed.as_deref()?).ok()?;
    let source_kind = match listen.source.map(|s| s.service) {
        Some(s) if s == "library" => ActivitySource::Local,
        Some(s) if s == "roon" => ActivitySource::Roon,
        Some(name) => ActivitySource::Service { name },
        None => ActivitySource::Unknown,
    };
    Some(MusicContent::Activity(Activity {
        uri: target.to_url(),
        played_at: listen.played_at,
        source_kind,
        duration_ms: listen.duration_ms.and_then(|d| u64::try_from(d).ok()),
    }))
}

/// The social v1 bookmark of a music URL or a public post (an item URI in its stored form,
/// [`crate::schemas::item_uri`]): the object and its path. `created_at` is kept.
pub fn bookmark_of(uri: &str, created_at: i64) -> Result<(PubkySocialBookmark, String), String> {
    let mut created = create_bookmark(uri)?;
    created.bookmark.created_at = created_at;
    Ok((created.bookmark, created.path))
}

/// The path the bookmark of a music URL or a public post lives at.
pub fn bookmark_path(uri: &str) -> Result<String, String> {
    let filename = pubky_social_specs::bookmark_filename(uri)?;
    Ok(PubkySocialBookmark::create_path(&filename))
}

/// What a stored bookmark names when the node can hold it: a music URL or a public Pubky post
/// (someone's collection, say), in its stored form, and the bookmark's time. `None` for a
/// bookmark of anything else or an invalid one. `path` is the bookmark's path; `body` its JSON.
pub fn music_bookmark(path: &str, body: &[u8]) -> Option<(String, i64)> {
    let filename = path.rsplit('/').next()?.strip_suffix(".json")?;
    let content: PubkySocialBookmark = serde_json::from_slice(body).ok()?;
    let target = bookmark_target(filename, &content).ok()?;
    // Music and public posts only: a bookmarked web page is another app's, not a music bookmark
    let uri = item_uri(&target)
        .ok()
        .filter(|u| ItemKind::of(u) != Some(ItemKind::Link))?;
    Some((uri, content.created_at))
}

/// `/pub/social/v1/tags/`: where tags live (pubky-social-specs v1). Nexus indexes a tag there on
/// an external URL or an app's object as a resource tag (upstream Nexus #1165).
pub fn tags_dir() -> String {
    namespace_path(Root::Pub, SOCIAL_NAMESPACE, "tags/")
}

/// The social v1 tag `label` on the music URL `uri`: the object, its id (the hash of
/// `uri:label`, the same id a `PubkyAppTag` had) and its path. `created_at` is kept. The label
/// must already be folded; the node lowercases it.
pub fn music_tag(
    uri: &str,
    label: &str,
    created_at: i64,
) -> Result<(PubkySocialTag, String, String), String> {
    let tag = PubkySocialTag {
        uri: uri.to_string(),
        label: label.to_string(),
        created_at,
        extra: Default::default(),
    };
    let id = tag.create_id();
    tag.validate(Some(&id), &pubky_social_specs::PUB_CTX)?;
    let path = PubkySocialTag::create_path(&id);
    Ok((tag, id, path))
}

/// Parse a legacy `PubkyAppTag` when it targets a canonical music URI.
pub fn parse_legacy_music_tag(bytes: &[u8]) -> Option<(String, String, i64)> {
    let t: pubky_app_specs::PubkyAppTag = serde_json::from_slice(bytes).ok()?;
    (pm_model::MusicUri::parse(&t.uri).is_ok()).then_some((t.uri, t.label, t.created_at))
}

/// The id a tag file at `path` (`…/tags/{id}.json`) claims.
pub fn tag_id_of(path: &str) -> Option<&str> {
    path.rsplit('/').next()?.strip_suffix(".json")
}

/// A tag read from `path`: its id and the tag when it is a valid social v1 tag on a canonical
/// music URL; `None` for anything else (another app's tag on a post, or junk).
pub fn music_tag_from(path: &str, body: &[u8]) -> Option<(String, PubkySocialTag)> {
    let id = tag_id_of(path)?;
    let tag: PubkySocialTag = serde_json::from_slice(body).ok()?;
    tag.validate(Some(id), &pubky_social_specs::PUB_CTX).ok()?;
    MusicUri::parse(&tag.uri).ok()?;
    Some((id.to_string(), tag))
}

/// A tag read from `path` for node/listener sync: accepts canonical music URLs as well as public
/// Pubky post URIs (collections tagged on Pubky).
pub fn node_tag_from(path: &str, body: &[u8]) -> Option<(String, PubkySocialTag)> {
    let id = tag_id_of(path)?;
    let tag: PubkySocialTag = serde_json::from_slice(body).ok()?;
    tag.validate(Some(id), &pubky_social_specs::PUB_CTX).ok()?;
    if MusicUri::parse(&tag.uri).is_err() && crate::schemas::post_uri(&tag.uri).is_none() {
        return None;
    }
    Some((id.to_string(), tag))
}

/// Result of classifying a remote social v1 tag file against `known_posts`.
#[derive(Debug, Clone)]
pub enum KnownTagOutcome {
    /// A valid tag on a music URI or a known public collection post.
    Music(String, PubkySocialTag),
    /// A valid tag on a public post URI not currently in `known_posts`, kept with its post URI so
    /// it can be imported once the post is known or deleted if it belongs to a closed collection.
    SkippedPost { id: String, post_uri: String },
    /// Non-music / non-post / invalid tag file, permanently skipped by id.
    Other(String),
}

/// Classify a remote social v1 tag file at `path` against `known_posts`.
pub fn classify_node_tag_known(
    path: &str,
    body: &[u8],
    known_posts: &std::collections::HashSet<String>,
) -> Option<KnownTagOutcome> {
    let id = tag_id_of(path)?.to_string();
    let Ok(tag) = serde_json::from_slice::<PubkySocialTag>(body) else {
        return Some(KnownTagOutcome::Other(id));
    };
    if tag.validate(Some(&id), &pubky_social_specs::PUB_CTX).is_err() {
        return Some(KnownTagOutcome::Other(id));
    }
    if MusicUri::parse(&tag.uri).is_ok() {
        return Some(KnownTagOutcome::Music(id, tag));
    }
    if let Some(post_uri) = crate::schemas::post_uri(&tag.uri) {
        if known_posts.contains(&post_uri) {
            return Some(KnownTagOutcome::Music(id, tag));
        }
        return Some(KnownTagOutcome::SkippedPost { id, post_uri });
    }
    Some(KnownTagOutcome::Other(id))
}

/// Like [`node_tag_from`], but accepts a public post URI only when it is in `known_posts` (an own
/// or followed collection the node knows), leaving tags on ordinary notes untouched.
pub fn node_tag_from_known(
    path: &str,
    body: &[u8],
    known_posts: &std::collections::HashSet<String>,
) -> Option<(String, PubkySocialTag)> {
    match classify_node_tag_known(path, body, known_posts)? {
        KnownTagOutcome::Music(id, tag) => Some((id, tag)),
        KnownTagOutcome::SkippedPost { .. } | KnownTagOutcome::Other(_) => None,
    }
}

/// A timestamp id for `micros`, the same encoding as v1 ids.
pub fn id_of(micros: i64) -> String {
    ids::timestamp_id(micros)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schemas::MusicContent;

    const OWNER: &str = "operrr8wsbpr3ue9d4qj41ge1kcc6r7fdiy6o3ugjrrhi4y77rdo";
    const SONG: &str = "https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69";
    const SONG2: &str = "https://musicbrainz.org/recording/0c1f0a3f-3c21-4f0d-9c33-2a8d8e36a3b1";

    fn owner() -> PubkyId {
        PubkyId::try_from(OWNER).unwrap()
    }

    fn t0() -> i64 {
        ids::now_micros() - 3_600_000_000
    }

    #[test]
    fn node_ids_are_v1_ids() {
        let t = 1_792_540_800_123_456;
        assert_eq!(micros_of(&id_of(t)), Some(t));
    }

    #[test]
    fn version_paths_parse_and_group() {
        let a = id_of(t0());
        let a2 = id_of(t0() + 5);
        let b = id_of(t0() + 9);
        let paths = vec![
            format!("/priv/social/v1/posts/{a}/{a}.json"),
            format!("/priv/social/v1/posts/{a}/{a2}-draft.json"),
            format!("/priv/social/v1/posts/{b}/{b}.json"),
            "/priv/social/v1/posts/junk/x.json".into(),
            format!("/priv/social/v1/files/{a}"),
        ];
        let h = heads(paths);
        assert_eq!(h.len(), 2);
        assert_eq!(h[&a].edit_id, a2);
        assert!(h[&a].path.ends_with("-draft.json"));
        assert_eq!(h[&a].versions.len(), 2);
        assert_eq!(h[&b].edit_id, b);
        assert_eq!(posts_dir(Root::Priv, "music"), "/priv/music/v1/posts/");
        assert_eq!(bookmarks_dir(), "/priv/social/v1/bookmarks/");
    }

    fn playlist(n: usize) -> Playlist {
        let created = t0();
        Playlist {
            name: "Road trip".into(),
            description: Some("Long drives".into()),
            image: None,
            items: (0..n)
                .map(|i| PlaylistItem {
                    uri: if i % 2 == 0 { SONG.into() } else { SONG2.into() },
                    added_at: created + i as i64 * 1000,
                    source: None,
                })
                .collect(),
            created_at: created,
            updated_at: created + 10_000_000,
            source_order: None,
            layout: None,
            original: None,
        }
    }

    #[test]
    fn pins_and_the_play_order_ride_in_ext_music() {
        let mut pl = playlist(2);
        pl.items[0].source = Some(ItemSource {
            service: "tidal".into(),
            uri: Some("https://tidal.com/track/50850120".into()),
        });
        pl.items[1].source = Some(ItemSource {
            service: "library".into(),
            uri: None,
        });
        pl.source_order = Some(vec!["tidal".into(), "library".into()]);
        let id = id_of(pl.created_at);
        let V1Post::Social(post) = to_v1(&MusicContent::Playlist(pl.clone())).unwrap() else {
            panic!("a playlist is a social collection")
        };
        let content: serde_json::Value = serde_json::from_str(&post.content).unwrap();
        assert_eq!(
            content["ext"]["music"]["source_order"],
            serde_json::json!(["tidal", "library"])
        );
        assert_eq!(content["items"][0]["ext"]["music"]["source"]["service"], "tidal");
        let Some(MusicContent::Playlist(back)) = from_social(&post, &id, &id) else {
            panic!("reads back")
        };
        assert_eq!(back.items[0].source, pl.items[0].source);
        assert_eq!(back.items[1].source, pl.items[1].source);
        assert_eq!(back.source_order, pl.source_order);
    }

    #[test]
    fn playlist_round_trips_as_a_collection() {
        let pl = playlist(3);
        let id = id_of(pl.created_at);
        let v1 = to_v1(&MusicContent::Playlist(pl.clone())).unwrap();
        assert_eq!(v1.namespace(), "social");
        let path = v1.version_path(&id, None, Root::Priv, &owner()).unwrap();
        assert_eq!(path, format!("/priv/social/v1/posts/{id}/{id}.json"));
        let json = v1.to_json();
        assert_eq!(json["kind"], "collection");
        let content: serde_json::Value = serde_json::from_str(json["content"].as_str().unwrap()).unwrap();
        assert_eq!(content["layout"], "list");
        assert_eq!(content["items"][1]["uri"], SONG2);
        assert_eq!(
            content["items"][1]["ext"]["music"]["added_at"],
            pl.items[1].added_at
        );

        // An edit is a new version above the head
        let edit = v1.version_path(&id, Some(&id), Root::Priv, &owner()).unwrap();
        let (eid, edit_id) = parse_version(&edit).unwrap();
        assert_eq!(eid, id);
        assert!(edit_id > id);

        let V1Post::Social(post) = v1 else { panic!() };
        let back = from_social(&post, &id, &edit_id).unwrap();
        let MusicContent::Playlist(back) = back else {
            panic!()
        };
        assert_eq!(back.name, pl.name);
        assert_eq!(back.description, pl.description);
        assert_eq!(back.created_at, micros_of(&id).unwrap());
        assert_eq!(back.updated_at, micros_of(&edit_id).unwrap());
        assert_eq!(back.items.len(), 3);
        assert_eq!(
            back.items[2].added_at, pl.items[2].added_at,
            "microseconds both ways"
        );
    }

    #[test]
    fn long_playlists_are_collections_too() {
        let short = to_v1(&MusicContent::Playlist(playlist(COLLECTION_MAX_ITEMS))).unwrap();
        let V1Post::Social(short) = short else { panic!() };
        assert!(!is_oversized(&short));
        let pl = playlist(2500);
        let id = id_of(pl.created_at);
        let v1 = to_v1(&MusicContent::Playlist(pl.clone())).unwrap();
        let V1Post::Social(post) = &v1 else { panic!() };
        assert!(is_oversized(post));
        assert!(size_parts(post).unwrap().len() >= 25, "checked in parts that fit");
        // Created, edited and published like any collection, and read back whole
        let path = v1.version_path(&id, None, Root::Priv, &owner()).unwrap();
        assert_eq!(path, format!("/priv/social/v1/posts/{id}/{id}.json"));
        let edit = v1.version_path(&id, Some(&id), Root::Priv, &owner()).unwrap();
        let (_, edit_id) = parse_version(&edit).unwrap();
        assert!(edit_id.as_str() > id.as_str());
        let (pub_path, body) = publish_plan(post, &id, &edit_id, &owner()).unwrap();
        assert_eq!(pub_path, format!("/pub/social/v1/posts/{id}/{edit_id}.json"));
        let bytes = serde_json::to_vec(&body).unwrap();
        let back = read_public_playlist(&bytes, &id, &edit_id, &owner()).unwrap();
        assert_eq!(back.items.len(), 2500);
        // The other rules still hold in every part
        let mut bad = post.clone();
        let mut c: PubkySocialCollectionContent = serde_json::from_str(&bad.content).unwrap();
        c.items[2200].uri = "not a uri at all".into();
        bad.content = serde_json::to_string(&c).unwrap();
        assert!(validate_social(&bad, &id, Root::Priv, &owner()).is_err());
    }

    /// JSON `layers` objects deep, each inside a string of the one around it.
    fn nested(layers: usize) -> String {
        let mut s = "1".to_string();
        for _ in 0..layers {
            let t = format!("{}{s}{}", "[".repeat(120), "]".repeat(120))
                .replace('\\', "\\u005c")
                .replace('"', "\\u0022");
            s = format!(r#"{{"$serde_json::private::RawValue":"{t}"}}"#);
        }
        s
    }

    /// Someone's collection with a very deep unknown member is read or refused like any other.
    #[test]
    fn a_public_playlist_with_a_very_deep_member_is_read_or_refused() {
        let pl = playlist(2);
        let id = id_of(pl.created_at);
        let v1 = to_v1(&MusicContent::Playlist(pl)).unwrap();
        let V1Post::Social(post) = &v1 else { panic!() };
        let edit = v1.version_path(&id, Some(&id), Root::Priv, &owner()).unwrap();
        let (_, edit_id) = parse_version(&edit).unwrap();
        let (_, body) = publish_plan(post, &id, &edit_id, &owner()).unwrap();
        let plain = serde_json::to_string(&body).unwrap();
        assert!(read_public_playlist(plain.as_bytes(), &id, &edit_id, &owner()).is_some());
        let deep = format!("{},\"note\":{}}}", plain.strip_suffix('}').unwrap(), nested(300));
        assert!(deep.len() < 1 << 20, "within what the node reads of a post");
        let _ = read_public_playlist(deep.as_bytes(), &id, &edit_id, &owner());
    }

    #[test]
    fn foreign_collections_and_posts_are_not_playlists() {
        let id = id_of(t0());
        let links = PubkySocialPost::new_collection(
            "Reading".into(),
            None,
            vec![PubkySocialCollectionItem::new(
                "https://example.com/a".into(),
                None,
            )],
            None,
            None,
        );
        assert_eq!(from_social(&links, &id, &id), None);
        let note = PubkySocialPost::new("hello".into(), PubkySocialPostKind::Note, None, None, Vec::new());
        assert_eq!(from_social(&note, &id, &id), None);
    }

    #[test]
    fn rated_reviews_are_music_reviews_and_text_only_ones_are_notes() {
        let created = t0();
        let id = id_of(created);
        let rated = Review {
            target_uri: SONG.into(),
            rating: Some(4),
            text: "Lovely".into(),
            created_at: created,
        };
        let v1 = to_v1(&MusicContent::Review(rated.clone())).unwrap();
        assert_eq!(v1.namespace(), "music");
        let path = v1.version_path(&id, None, Root::Pub, &owner()).unwrap();
        assert_eq!(path, format!("/pub/music/v1/posts/{id}/{id}.json"));
        let V1Post::Music(post) = &v1 else { panic!() };
        assert_eq!(pubky_music_specs::read_review(post).unwrap().rating, 4);
        let MusicContent::Review(back) = from_music(post, &id).unwrap() else {
            panic!()
        };
        assert_eq!(back, rated);

        let plain = Review {
            rating: None,
            ..rated.clone()
        };
        let v1 = to_v1(&MusicContent::Review(plain.clone())).unwrap();
        assert_eq!(v1.namespace(), "social");
        v1.version_path(&id, None, Root::Priv, &owner()).unwrap();
        let V1Post::Social(note) = &v1 else { panic!() };
        assert_eq!(note.embed.as_deref(), Some(SONG));
        let MusicContent::Review(back) = from_social(note, &id, &id).unwrap() else {
            panic!()
        };
        assert_eq!(back, plain);

        // A rating alone, from another client
        let seven = pubky_music_specs::review(7, None, SONG.into());
        let MusicContent::Review(r) = from_music(&seven, &id).unwrap() else {
            panic!()
        };
        assert_eq!((r.rating, r.text.as_str()), (Some(7), ""));
        crate::schemas::MusicPost::new(MusicContent::Review(r))
            .validate(Some(&id))
            .unwrap();
    }

    #[test]
    fn plays_are_listens_under_either_root() {
        let a = Activity {
            uri: SONG.into(),
            played_at: t0(),
            source_kind: ActivitySource::Service { name: "TIDAL".into() },
            duration_ms: Some(200_000),
        };
        let id = id_of(a.played_at);
        let v1 = to_v1(&MusicContent::Activity(a.clone())).unwrap();
        let path = v1.version_path(&id, None, Root::Priv, &owner()).unwrap();
        assert!(path.starts_with("/priv/music/v1/posts/"), "{path}");
        // A public history writes the same listen under /pub/
        let path = v1.version_path(&id, None, Root::Pub, &owner()).unwrap();
        assert!(path.starts_with("/pub/music/v1/posts/"), "{path}");
        let V1Post::Music(post) = &v1 else { panic!() };
        let listen = pubky_music_specs::read_listen(post).unwrap();
        assert_eq!(listen.played_at, a.played_at, "microseconds");
        assert_eq!(listen.source.unwrap().service, "tidal");
    }

    #[test]
    fn bookmarks_are_v1_bookmarks() {
        let uri = MusicUri::parse(SONG).unwrap();
        let (b, path) = bookmark_of(&uri.to_url(), 1_792_540_800_000_000).unwrap();
        assert!(path.starts_with("/priv/social/v1/bookmarks/"), "{path}");
        assert_eq!(bookmark_path(&uri.to_url()).unwrap(), path);
        let body = serde_json::to_vec(&b).unwrap();
        assert_eq!(
            music_bookmark(&path, &body),
            Some((uri.to_url(), 1_792_540_800_000_000))
        );
        // Someone's public collection, bookmarked
        let post = format!("pubky://{OWNER}/pub/social/v1/posts/{}", id_of(t0()));
        let (pb, ppath) = bookmark_of(&post, 7).unwrap();
        assert_eq!(
            music_bookmark(&ppath, &serde_json::to_vec(&pb).unwrap()),
            Some((post, 7))
        );
        // A bookmark of something that is not music
        let (other, opath) = {
            let c = create_bookmark("https://example.com/").unwrap();
            (c.bookmark, c.path)
        };
        assert_eq!(music_bookmark(&opath, &serde_json::to_vec(&other).unwrap()), None);
    }

    #[test]
    fn a_collection_keeps_its_layout_and_mixed_items() {
        let mut pl = playlist(1);
        let post = format!("pubky://{OWNER}/pub/social/v1/posts/0033SCZXVEPNG");
        pl.items.push(PlaylistItem {
            uri: "https://musicbrainz.org/release/1b021cc5-ab1f-4a96-8a4b-a1a9a5e4bd0a".into(),
            added_at: pl.created_at,
            source: None,
        });
        pl.items.push(PlaylistItem {
            uri: post.clone(),
            added_at: pl.created_at,
            source: None,
        });
        pl.layout = Some("visual".into());
        pl.original = Some(format!("pubky://{OWNER}/pub/social/v1/posts/{}", id_of(t0() - 7)));
        let id = id_of(pl.created_at);
        let v1 = to_v1(&MusicContent::Playlist(pl.clone())).unwrap();
        // Valid under either root (the post is public)
        v1.version_path(&id, None, Root::Priv, &owner()).unwrap();
        v1.version_path(&id, None, Root::Pub, &owner()).unwrap();
        let V1Post::Social(post_v1) = &v1 else { panic!() };
        let content: serde_json::Value = serde_json::from_str(&post_v1.content).unwrap();
        assert_eq!(content["layout"], "visual");
        assert_eq!(content["items"][2]["uri"], post);
        let Some(MusicContent::Playlist(back)) = from_social(post_v1, &id, &id) else {
            panic!("reads back")
        };
        assert_eq!(back.layout.as_deref(), Some("visual"));
        assert_eq!(back.original, pl.original, "a duplicate names its original");
        assert_eq!(content["ext"]["music"]["original"], pl.original.clone().unwrap());
        assert_eq!(
            back.items.iter().map(|i| i.uri.as_str()).collect::<Vec<_>>(),
            pl.items.iter().map(|i| i.uri.as_str()).collect::<Vec<_>>()
        );
        // A newer writer's layout reads as a list; a web link is kept as a link (B3)
        let mut c: PubkySocialCollectionContent = serde_json::from_str(&post_v1.content).unwrap();
        c.layout = Some(PubkySocialCollectionLayout::from("carousel".to_string()));
        c.items.push(PubkySocialCollectionItem::new(
            "https://example.com/a".into(),
            None,
        ));
        let mut other = post_v1.clone();
        other.content = serde_json::to_string(&c).unwrap();
        let Some(MusicContent::Playlist(back)) = from_social(&other, &id, &id) else {
            panic!("still music")
        };
        assert_eq!((back.layout, back.items.len()), (None, 4));
        assert_eq!(back.items[3].kind(), Some(ItemKind::Link));
        // Posts only, no ext.music: someone's reading list, not music
        let posts = PubkySocialPost::new_collection(
            "Reading".into(),
            None,
            vec![PubkySocialCollectionItem::new(post, None)],
            None,
            None,
        );
        assert_eq!(from_social(&posts, &id, &id), None);
        // An empty one is a new collection
        let empty = PubkySocialPost::new_collection("New".into(), None, Vec::new(), None, None);
        assert!(matches!(
            from_social(&empty, &id, &id),
            Some(MusicContent::Playlist(_))
        ));
    }

    #[test]
    fn a_collection_holds_music_when_one_of_its_items_is_music() {
        let post =
            "pubky://operrr8wsbpr3ue9d4qj41ge1kcc6r7fdiy6o3ugjrrhi4y77rdo/pub/social/v1/posts/0034A0X7NJ52A";
        let holds = |items: serde_json::Value| {
            holds_music(&serde_json::json!({"name": "Mix", "items": items}).to_string())
        };
        for link in [
            SONG,
            "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
            "https://tidal.com/browse/track/50850120",
        ] {
            assert!(holds(serde_json::json!([{"uri": post}, {"uri": link}])), "{link}");
        }
        assert!(!holds(serde_json::json!([])), "an empty one has nothing to show");
        // A post keeps no music by being added in Odeion, which marks every item
        assert!(!holds(serde_json::json!([
            {"uri": post, "ext": {"music": {"added_at": 1}}},
            {"uri": "https://example.com/article"}
        ])));
        // The older shape (plain strings) and what is no collection at all
        assert!(!holds(serde_json::json!([SONG])));
        assert!(!holds_music("") && !holds_music("just words"));
    }

    #[test]
    fn listens_read_back_as_plays() {
        let a = Activity {
            uri: SONG.into(),
            played_at: t0(),
            source_kind: ActivitySource::Local,
            duration_ms: Some(200_000),
        };
        let id = id_of(a.played_at);
        let V1Post::Music(post) = to_v1(&MusicContent::Activity(a.clone())).unwrap() else {
            panic!()
        };
        let Some(MusicContent::Activity(back)) = from_music(&post, &id) else {
            panic!("a listen reads back")
        };
        assert_eq!(back, a);
        // Another app's listen without a source
        // In milliseconds, as an older writer put it
        let bare = pubky_music_specs::listen(1_792_540_800_000, None, None, SONG.into());
        let Some(MusicContent::Activity(back)) = from_music(&bare, &id) else {
            panic!()
        };
        assert_eq!(
            (back.played_at, back.source_kind),
            (1_792_540_800_000_000, ActivitySource::Unknown)
        );
    }

    #[test]
    fn tags_are_social_v1_tags_with_the_old_ids() {
        use pubky_app_specs::traits::HashId as _;
        let (tag, id, path) = music_tag(SONG, "late-night", 1_792_540_800_000_000).unwrap();
        assert_eq!(path, format!("{}{id}.json", tags_dir()));
        assert_eq!(tags_dir(), "/pub/social/v1/tags/");
        // The id a PubkyAppTag had for the same uri and label: the library's ids carry over
        let old = pubky_app_specs::PubkyAppTag {
            uri: SONG.into(),
            label: "late-night".into(),
            created_at: 1,
        };
        assert_eq!(old.create_id(), id);
        let body = serde_json::to_vec(&tag).unwrap();
        let (back_id, back) = music_tag_from(&path, &body).unwrap();
        assert_eq!(
            (back_id.as_str(), back.label.as_str()),
            (id.as_str(), "late-night")
        );
        // Refused: an unfolded label, a wrong id, a tag on a post (not music)
        assert!(music_tag(SONG, "Loud", 1).is_err());
        assert!(music_tag_from(&format!("{}{}.json", tags_dir(), "X".repeat(26)), &body).is_none());
        let post = format!("pubky://{OWNER}/pub/social/v1/posts/0033SCZXVEPNG");
        let (t, _, p) = music_tag(&post, "nice", 1).unwrap();
        assert!(music_tag_from(&p, &serde_json::to_vec(&t).unwrap()).is_none());
        assert!(node_tag_from(&p, &serde_json::to_vec(&t).unwrap()).is_some());
    }

    /// pubky-social-migrator (npm) copies a person's `/pub/pubky.app/` tree to v1 with these
    /// transforms and never deletes. Where it and the node's own move touch the same object, they
    /// write the same path, so the two converge instead of making duplicates: a tag on a music
    /// URL keeps its id, a bookmark is keyed by its target, a follow by the followee.
    #[test]
    fn the_spec_migrator_writes_where_the_node_does() {
        use pubky_app_specs::traits::HashId as _;
        use pubky_social_specs::migrate::MigrationCtx;
        let mut ctx = MigrationCtx::new(owner());
        let migrated = |ctx: &mut MigrationCtx, path: &str, body: Vec<u8>| {
            let m = ctx.migrate(path, &body).unwrap();
            assert_eq!(m.writes.len(), 1, "{path}");
            format!("/{}", m.writes[0].0)
        };
        // A tag the node wrote under pubky.app/tags/ before 2026-10-21
        let old = pubky_app_specs::PubkyAppTag {
            uri: SONG.into(),
            label: "calm".into(),
            created_at: 1_792_540_800_000_000,
        };
        let (_, _, node_path) = music_tag(SONG, "calm", old.created_at).unwrap();
        let path = migrated(
            &mut ctx,
            &format!("pub/pubky.app/tags/{}", old.create_id()),
            serde_json::to_vec(&old).unwrap(),
        );
        assert_eq!(path, node_path);
        // A bookmark of a music URL made in pubky.app
        let b = pubky_app_specs::PubkyAppBookmark {
            uri: SONG.into(),
            created_at: 1_792_540_800_000_000,
        };
        let path = migrated(
            &mut ctx,
            &format!("pub/pubky.app/bookmarks/{}", b.create_id()),
            serde_json::to_vec(&b).unwrap(),
        );
        assert_eq!(path, bookmark_path(SONG).unwrap());
        // A follow the node wrote in the older form
        let followee = "pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy";
        let path = migrated(
            &mut ctx,
            &format!("pub/pubky.app/follows/{followee}"),
            br#"{"created_at":1792540800000000}"#.to_vec(),
        );
        assert_eq!(path, pubky_social_specs::PubkySocialFollow::create_path(followee));
        // The node's older music objects were private: the migrator never reads /priv
        assert!(ctx
            .migrate(&format!("priv/pubky.app/posts/{}", id_of(t0())), b"{}")
            .is_err());
        // A post both could move keeps its id: v0 posts/{id} becomes v1 posts/{id}/{id}.json,
        // the path the node's first version of the same id takes
        let id = id_of(t0());
        let note = pubky_app_specs::PubkyAppPost::new(
            "hello".into(),
            pubky_app_specs::PubkyAppPostKind::Short,
            None,
            None,
            None,
        );
        let path = migrated(
            &mut ctx,
            &format!("pub/pubky.app/posts/{id}"),
            serde_json::to_vec(&note).unwrap(),
        );
        assert_eq!(path, PubkySocialPost::create_path_in(Root::Pub, &id, &id, None));
    }

    #[test]
    fn node_tag_from_known_keeps_known_posts_and_ignores_unknown_notes() {
        let col_uri = format!("pubky://{OWNER}/pub/social/v1/posts/{}", id_of(t0()));
        let note_uri = format!("pubky://{OWNER}/pub/social/v1/posts/{}", id_of(t0() + 10));
        let mut known = std::collections::HashSet::new();
        known.insert(col_uri.clone());

        let (tag_col, id_col, path_col) = music_tag(&col_uri, "ambient", t0()).unwrap();
        let bytes_col = serde_json::to_vec(&tag_col).unwrap();
        assert_eq!(
            node_tag_from_known(&path_col, &bytes_col, &known).map(|(id, _)| id),
            Some(id_col)
        );

        let (tag_note, _, path_note) = music_tag(&note_uri, "thought", t0() + 1).unwrap();
        let bytes_note = serde_json::to_vec(&tag_note).unwrap();
        assert!(node_tag_from_known(&path_note, &bytes_note, &known).is_none());

        let (tag_song, id_song, path_song) = music_tag(SONG, "techno", t0() + 2).unwrap();
        let bytes_song = serde_json::to_vec(&tag_song).unwrap();
        assert_eq!(
            node_tag_from_known(&path_song, &bytes_song, &known).map(|(id, _)| id),
            Some(id_song)
        );
    }

    #[test]
    fn deletion_marks_are_ignored_by_parse_version_and_extracted_by_deleted_marks() {
        let a = id_of(t0());
        let mark = deleted_mark_path(&a);
        assert_eq!(mark, format!("/priv/social/v1/posts/{a}/deleted.json"));
        assert!(parse_version(&mark).is_none(), "deleted.json is not a version");
        assert_eq!(deleted_mark_id(&mark).as_deref(), Some(a.as_str()));
        assert!(deleted_mark_id(&format!("/pub/social/v1/posts/{a}/deleted.json")).is_none());
        let ver = format!("/priv/social/v1/posts/{a}/{a}.json");
        let h = heads(vec![ver.clone(), mark.clone()]);
        assert_eq!(h.len(), 1);
        assert_eq!(h[&a].versions, vec![ver]);
        let marks = deleted_marks(vec![mark, format!("/priv/social/v1/posts/{a}/{a}.json")]);
        assert!(marks.contains(&a));
        assert_eq!(marks.len(), 1);
    }
}
