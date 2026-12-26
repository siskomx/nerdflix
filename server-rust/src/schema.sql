CREATE TABLE IF NOT EXISTS media (
    id INTEGER PRIMARY KEY,
    path TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS profiles (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    kids INTEGER NOT NULL DEFAULT 0,
    max_rating TEXT,
    libraries TEXT,
    created_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO profiles (id, name, created_at) VALUES (1, 'Admin', 0);
CREATE TABLE IF NOT EXISTS progress (
    profile_id INTEGER NOT NULL DEFAULT 1 REFERENCES profiles(id) ON DELETE CASCADE,
    media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    pos REAL NOT NULL,
    duration REAL NOT NULL,
    watched INTEGER NOT NULL DEFAULT 0,
    updated INTEGER NOT NULL,
    PRIMARY KEY (profile_id, media_id)
);
CREATE TABLE IF NOT EXISTS watchlist (
    profile_id INTEGER NOT NULL DEFAULT 1 REFERENCES profiles(id) ON DELETE CASCADE,
    media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    added INTEGER NOT NULL,
    PRIMARY KEY (profile_id, media_id)
);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    type TEXT NOT NULL CHECK (type IN ('video','audio','books','photos','comics','musicvideos','homevideos','games'))
);
CREATE TABLE IF NOT EXISTS libraries (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS remotes (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    type TEXT NOT NULL,
    path TEXT NOT NULL DEFAULT '',
    cfg TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen INTEGER
);
CREATE TABLE IF NOT EXISTS invites (
    id INTEGER PRIMARY KEY,
    code_hash TEXT UNIQUE NOT NULL,
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    label TEXT NOT NULL DEFAULT '',
    expires INTEGER NOT NULL,
    max_uses INTEGER NOT NULL,
    uses INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    created INTEGER NOT NULL,
    last_seen INTEGER
);
CREATE TABLE IF NOT EXISTS markers (
    media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('intro','credits')),
    start REAL NOT NULL,
    end REAL NOT NULL CHECK (end > start),
    PRIMARY KEY (media_id, kind)
);
CREATE TABLE IF NOT EXISTS channel_favs (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    k TEXT NOT NULL,
    PRIMARY KEY (profile_id, k)
);
CREATE TABLE IF NOT EXISTS channels (
    id INTEGER PRIMARY KEY,
    number INTEGER NOT NULL,
    name TEXT NOT NULL,
    source TEXT NOT NULL UNIQUE,
    epoch INTEGER NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS webvideo_sources (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    api TEXT NOT NULL,
    file TEXT NOT NULL,
    refreshed_at INTEGER,
    manifest TEXT
);
CREATE TABLE IF NOT EXISTS webvideo_items (
    id INTEGER PRIMARY KEY,
    source_id INTEGER NOT NULL REFERENCES webvideo_sources(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    year INTEGER,
    poster TEXT,
    overview TEXT NOT NULL DEFAULT '',
    rating REAL,
    type TEXT,
    UNIQUE (source_id, key)
);
CREATE INDEX IF NOT EXISTS webvideo_browse ON webvideo_items(source_id, type, title COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS live_sources (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('hdhomerun','xtream','m3u')),
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    username TEXT,
    password TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    max_conn INTEGER,
    epg_url TEXT,
    content TEXT,
    use_vpn INTEGER NOT NULL DEFAULT 0,
    public_streams INTEGER NOT NULL DEFAULT 0,
    refreshed_at INTEGER
);
CREATE TABLE IF NOT EXISTS live_channels (
    id INTEGER PRIMARY KEY,
    source_id INTEGER NOT NULL REFERENCES live_sources(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    name TEXT NOT NULL,
    logo TEXT,
    grp TEXT,
    ref TEXT NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0,
    epg_id TEXT,
    stream_url TEXT,
    country TEXT,
    lang TEXT,
    health_ok INTEGER,
    health_at INTEGER,
    use_vpn INTEGER NOT NULL DEFAULT 0,
    UNIQUE (source_id, ref)
);
CREATE TABLE IF NOT EXISTS live_recent (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    channel_id INTEGER NOT NULL REFERENCES live_channels(id) ON DELETE CASCADE,
    viewed_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, channel_id)
);
CREATE TABLE IF NOT EXISTS live_epg (
    source_id INTEGER NOT NULL REFERENCES live_sources(id) ON DELETE CASCADE,
    epg_id TEXT NOT NULL,
    start INTEGER NOT NULL,
    stop INTEGER NOT NULL,
    title TEXT NOT NULL,
    descr TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (source_id, epg_id, start)
);
CREATE TABLE IF NOT EXISTS recordings (
    id INTEGER PRIMARY KEY,
    channel_id INTEGER NOT NULL,
    channel TEXT NOT NULL,
    title TEXT NOT NULL,
    start INTEGER NOT NULL,
    stop INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'scheduled',
    error TEXT,
    rule_id INTEGER,
    file TEXT,
    output_directory TEXT,
    UNIQUE(channel_id,start)
);
CREATE TABLE IF NOT EXISTS recording_staging (
    name TEXT PRIMARY KEY NOT NULL,
    directory TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recording_rules (
    id INTEGER PRIMARY KEY,
    channel_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    UNIQUE(channel_id,title)
);
CREATE TABLE IF NOT EXISTS playlists (
    id INTEGER PRIMARY KEY,
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS playlist_items (
    playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    pos INTEGER NOT NULL,
    PRIMARY KEY (playlist_id, media_id)
);
CREATE TABLE IF NOT EXISTS collections (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_items (
    collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    pos INTEGER NOT NULL,
    PRIMARY KEY (collection_id, media_id)
);
CREATE TABLE IF NOT EXISTS photos (
    id INTEGER PRIMARY KEY,
    path TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    album TEXT NOT NULL,
    taken INTEGER NOT NULL,
    lat REAL,
    lon REAL,
    size INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    missing INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS books (
    id INTEGER PRIMARY KEY,
    path TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    author TEXT,
    format TEXT NOT NULL CHECK (format IN ('epub','pdf')),
    cover TEXT,
    size INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    missing INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS book_progress (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    loc TEXT NOT NULL,
    pct REAL NOT NULL,
    updated INTEGER NOT NULL,
    PRIMARY KEY (profile_id, book_id)
);
CREATE INDEX IF NOT EXISTS photos_album ON photos(album, taken);
CREATE TABLE IF NOT EXISTS podcasts (
    id INTEGER PRIMARY KEY,
    url TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    image TEXT,
    refreshed_at INTEGER
);
CREATE TABLE IF NOT EXISTS podcast_episodes (
    id INTEGER PRIMARY KEY,
    podcast_id INTEGER NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
    guid TEXT NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    pub INTEGER NOT NULL,
    duration REAL,
    desc TEXT NOT NULL DEFAULT '',
    UNIQUE(podcast_id,guid)
);
CREATE TABLE IF NOT EXISTS podcast_progress (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    episode_id INTEGER NOT NULL REFERENCES podcast_episodes(id) ON DELETE CASCADE,
    pos REAL NOT NULL,
    duration REAL,
    updated INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(profile_id,episode_id)
);
CREATE TABLE IF NOT EXISTS comics (
    id INTEGER PRIMARY KEY,
    path TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    pages INTEGER NOT NULL,
    size INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    missing INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS comic_progress (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    comic_id INTEGER NOT NULL REFERENCES comics(id) ON DELETE CASCADE,
    page INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    PRIMARY KEY (profile_id, comic_id)
);
CREATE TABLE IF NOT EXISTS games (
    id INTEGER PRIMARY KEY,
    path TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    ext TEXT NOT NULL,
    size INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    missing INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS game_states (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    data BLOB NOT NULL,
    updated INTEGER NOT NULL,
    PRIMARY KEY (profile_id, game_id)
);
CREATE TABLE IF NOT EXISTS media_edits (
    media_id INTEGER PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
    title TEXT,
    year INTEGER,
    overview TEXT,
    poster TEXT,
    show_key TEXT
);
CREATE TABLE IF NOT EXISTS trash (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    folder TEXT NOT NULL,
    dir TEXT NOT NULL,
    names TEXT NOT NULL,
    size INTEGER NOT NULL,
    deleted INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    year INTEGER,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','approved','declined')),
    created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS watch_time (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    seconds REAL NOT NULL,
    PRIMARY KEY (profile_id, day)
);
CREATE TABLE IF NOT EXISTS taste (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    k TEXT NOT NULL,
    vote INTEGER NOT NULL CHECK (vote IN (-1, 1)),
    PRIMARY KEY (profile_id, k)
);
CREATE TABLE IF NOT EXISTS show_air (tmdb_id INTEGER PRIMARY KEY, checked INTEGER NOT NULL, last TEXT, next TEXT);
CREATE TABLE IF NOT EXISTS captions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    lang TEXT NOT NULL,
    title TEXT NOT NULL,
    vtt TEXT NOT NULL,
    created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS captions_media ON captions(media_id);
-- Files that this server is fetching from another one. A row goes away when its file is complete.
CREATE TABLE IF NOT EXISTS copies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL UNIQUE,
    url TEXT NOT NULL,
    name TEXT NOT NULL,
    library INTEGER NOT NULL,
    folder TEXT NOT NULL,
    version TEXT
);
CREATE TABLE IF NOT EXISTS match_overrides (k TEXT PRIMARY KEY, tmdb_id INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS person_bio (name TEXT PRIMARY KEY, bio TEXT NOT NULL, born TEXT, place TEXT);
CREATE TABLE IF NOT EXISTS webhooks (
    id INTEGER PRIMARY KEY,
    url TEXT NOT NULL,
    events TEXT NOT NULL,
    secret TEXT NOT NULL,
    last_status TEXT
);
CREATE VIRTUAL TABLE IF NOT EXISTS media_fts USING fts5(key, tokenize = 'trigram');
