// SPDX-License-Identifier: MPL-2.0
// Emby JSON to Spool's normalized shapes (see sdk/provider.d.ts).
import { array, id, itemId, object, records, text } from './dto.mjs';

// Lists leave out the date of the last play unless it is named here.
export const fields = 'UserDataLastPlayedDate,SortName,Overview,ProductionYear,PremiereDate,EndDate,Status,DateCreated,DateLastContentAdded,'
    + 'ImageTags,BackdropImageTags,ParentBackdropImageTags,ParentThumbImageTag,SeriesPrimaryImageTag,UserData,'
    + 'RunTimeTicks,ChildCount,RecursiveItemCount,LocationType,Genres,Tags,Studios,ProviderIds,'
    + 'OfficialRating,CommunityRating,CriticRating,AlbumPrimaryImageTag';

export const detailFields = fields + ',People,MediaSources,ExternalUrls,Chapters';

export const collectionTypes = {
    movies: 'Movie', tvshows: 'Series', playlists: 'Playlist', boxsets: 'BoxSet',
    music: 'MusicAlbum', books: 'Book,AudioBook', photos: 'PhotoAlbum,Photo', musicvideos: 'MusicVideo',
    homevideos: 'Folder,Video,PhotoAlbum,Photo'
};

// Ticks can exceed JS's safe integers; pass them on as decimal strings.
export function ticks(value) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value === 'string' && /^\d+$/.test(value)) {
        const decimal = value.replace(/^0+(?=\d)/, '');
        return decimal.length < 19 || (decimal.length === 19 && decimal <= '9223372036854775807') ? decimal : undefined;
    }
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined;
}

// Emby writes seven fractional digits, which Date.parse does not take.
export function time(value) {
    if (typeof value !== 'string' || !value)
        return 0;
    const parsed = Date.parse(value.replace(/(\.\d{3})\d+/, '$1'));
    return Number.isFinite(parsed) ? parsed : 0;
}

const programmeFlags = [['IsLive', 'live'], ['IsPremiere', 'premiere'], ['IsRepeat', 'repeat'], ['IsNew', 'new'],
    ['IsHD', 'hd'], ['IsMovie', 'movie'], ['IsSeries', 'series'], ['IsNews', 'news'], ['IsKids', 'kids'],
    ['IsSports', 'sports']];

// One guide cell; undefined when the row has no usable identity or airing window.
export function programme(raw) {
    if (!object(raw) || !itemId(raw.Id) || !itemId(raw.ChannelId))
        return undefined;
    const start = time(raw.StartDate);
    const end = time(raw.EndDate);
    if (!start || !end || end <= start)
        return undefined;
    const cell = { id: itemId(raw.Id), channelId: itemId(raw.ChannelId), title: text(raw.Name), startMs: start, endMs: end };
    if (text(raw.EpisodeTitle))
        cell.episodeTitle = raw.EpisodeTitle;
    if (Number.isInteger(raw.ParentIndexNumber))
        cell.season = raw.ParentIndexNumber;
    if (Number.isInteger(raw.IndexNumber))
        cell.episode = raw.IndexNumber;
    const tag = text(object(raw.ImageTags) ? raw.ImageTags.Primary : '');
    if (tag)
        cell.thumbTag = tag;
    const flags = programmeFlags.filter(([key]) => raw[key] === true).map(([, flag]) => flag);
    if (flags.length)
        cell.flags = flags;
    return cell;
}

export const mediaSources = value => records(value).filter(source => id(source.Id) !== undefined);
const typedStreams = value => records(value).filter(s => ['Video', 'Audio', 'Subtitle'].includes(s.Type));
export const videoStreams = value => typedStreams(value).filter(s => s.Type === 'Video');
export const tracks = value => typedStreams(value).filter(s => Number.isSafeInteger(s.Index) && s.Index >= 0);
export const container = value => text(value).split(',')[0];
export const rows = value => Array.isArray(value) ? value : array(value && value.Items);
const metric = value => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

// Emby names HDR formats differently from the rest of Spool's providers.
const rangeTypes = new Map([['DolbyVision', 'DOVI'], ['Hdr10', 'HDR10'], ['Hdr10Plus', 'HDR10Plus'], ['HyperLogGamma', 'HLG']]);

export function stream(raw) {
    return {
        index: raw.Index, type: raw.Type, codec: text(raw.Codec), profile: text(raw.Profile),
        language: text(raw.Language), title: text(raw.DisplayTitle) || text(raw.Title),
        width: metric(raw.Width), height: metric(raw.Height), frameRate: metric(raw.RealFrameRate) || metric(raw.AverageFrameRate),
        bitrate: metric(raw.BitRate), bitDepth: metric(raw.BitDepth), channels: metric(raw.Channels),
        sampleRate: metric(raw.SampleRate), range: text(raw.VideoRange),
        rangeType: rangeTypes.get(raw.ExtendedVideoType) || text(raw.VideoRange),
        default: raw.IsDefault === true, forced: raw.IsForced === true, external: raw.IsExternal === true,
        interlaced: raw.IsInterlaced === true
    };
}

// Only the file name leaves the server: full paths reveal its layout.
function variant(raw) {
    return {
        id: id(raw.Id), label: text(raw.Name), container: container(raw.Container),
        filename: /^[a-z][a-z\d+.-]*:\/\//i.test(text(raw.Path)) ? '' : text(raw.Path).split(/[\\/]/).pop(),
        sizeBytes: ticks(raw.Size), bitrate: metric(raw.Bitrate), runtimeTicks: ticks(raw.RunTimeTicks),
        streams: tracks(raw.MediaStreams).map(stream)
    };
}

const containerTypes = new Set(['Series', 'Season', 'BoxSet', 'Playlist']);

export function item(raw, features = {}) {
    const key = itemId(raw && raw.Id);
    if (!key)
        throw new Error('missing_id');
    const user = raw.UserData || {};
    const images = raw.ImageTags || {};
    const type = text(raw.Type) || 'Folder';
    const container = containerTypes.has(type);
    const countable = metric(raw.RecursiveItemCount) > 0;
    const result = {
        id: key, title: text(raw.Name), sortName: text(raw.SortName), type: type,
        entryId: id(raw.PlaylistItemId),
        overview: raw.Overview || '', year: raw.ProductionYear || 0,
        runtimeTicks: ticks(raw.RunTimeTicks), resumeTicks: ticks(user.PlaybackPositionTicks),
        favorite: user.IsFavorite === true,
        // Empty containers (zero countable episodes) must not show a watched mark or a 0 count.
        played: container ? countable && user.Played === true : user.Played === true,
        unplayedCount: container && countable && Number.isSafeInteger(user.UnplayedItemCount)
            && user.UnplayedItemCount >= 0 ? user.UnplayedItemCount : undefined,
        playCount: metric(user.PlayCount),
        datePlayed: text(user.LastPlayedDate), dateCreated: raw.DateCreated || '',
        dateUpdated: raw.DateLastContentAdded || '', premiereDate: raw.PremiereDate || '', endDate: raw.EndDate || '',
        status: raw.Status || '', childCount: raw.ChildCount || raw.RecursiveItemCount || 0,
        virtual: raw.LocationType === 'Virtual',
        seriesId: id(raw.SeriesId), seriesName: raw.SeriesName || '', seasonId: id(raw.SeasonId),
        // Season 0 holds specials; keep it rather than reading it as missing.
        season: Number.isInteger(raw.ParentIndexNumber) ? raw.ParentIndexNumber : undefined,
        episode: Number.isInteger(raw.IndexNumber) ? raw.IndexNumber : undefined,
        // A file holding several episodes (S01E01-E02) ends its range here.
        episodeEnd: Number.isInteger(raw.IndexNumberEnd) && Number.isInteger(raw.IndexNumber)
            && raw.IndexNumberEnd > raw.IndexNumber ? raw.IndexNumberEnd : undefined,
        album: raw.Album || '', albumId: id(raw.AlbumId), albumArtist: raw.AlbumArtist || '',
        posterTag: images.Primary || '', logoTag: images.Logo || '', bannerTag: images.Banner || '',
        thumbTag: text(images.Thumb) || (features.artworkOwners && itemId(raw.ParentThumbItemId) ? text(raw.ParentThumbImageTag) : ''),
        thumbItemId: text(images.Thumb) || !features.artworkOwners ? undefined : itemId(raw.ParentThumbItemId),
        backdropTag: text(array(raw.BackdropImageTags)[0])
            || (features.artworkOwners && itemId(raw.ParentBackdropItemId) ? text(array(raw.ParentBackdropImageTags)[0]) : ''),
        backdropItemId: text(array(raw.BackdropImageTags)[0]) || !features.artworkOwners ? undefined : itemId(raw.ParentBackdropItemId),
        seriesPosterTag: raw.SeriesPrimaryImageTag || '', albumPosterTag: raw.AlbumPrimaryImageTag || '',
        genres: array(raw.Genres).filter(text), tags: array(raw.Tags).filter(text), studios: records(raw.Studios).map(s => text(s.Name)).filter(Boolean),
        officialRating: raw.OfficialRating || '', communityRating: raw.CommunityRating || 0,
        criticRating: raw.CriticRating || 0, externalIds: object(raw.ProviderIds) ? raw.ProviderIds : {}
    };
    if (result.type === 'TvChannel') {
        const number = text(raw.ChannelNumber) || text(raw.Number);
        if (number)
            result.channelNumber = number;
        if (raw.ChannelType === 'Radio')
            result.radio = true;
        const airing = object(raw.CurrentProgram) ? programme(Object.assign({ ChannelId: raw.Id }, raw.CurrentProgram)) : undefined;
        if (airing)
            result.airing = airing;
    } else if (raw.Type === 'Program') {
        // Emby calls a guide entry a Program; Spool's name says what it is.
        result.type = 'TvProgram';
        const cell = programme(raw);
        if (cell) {
            result.channelId = cell.channelId;
            result.startMs = cell.startMs;
            result.endMs = cell.endMs;
        }
        if (text(raw.ChannelName))
            result.channelName = raw.ChannelName;
    }
    if (raw.People)
        result.people = records(raw.People).filter(p => itemId(p.Id)).map(p => ({
            id: itemId(p.Id), name: text(p.Name), type: text(p.Type), role: text(p.Role), imageTag: text(p.PrimaryImageTag)
        }));
    if (raw.MediaSources)
        result.variants = mediaSources(raw.MediaSources).map(variant);
    if (raw.ExternalUrls)
        result.links = records(raw.ExternalUrls).filter(link => /^https?:\/\/[^/@?#\s\\]+(?:[/?#]|$)/i.test(text(link.Url)))
            .map(link => ({ name: text(link.Name), url: link.Url }));
    return result;
}

export function page(result, start, limit, features = {}) {
    const raw = rows(result);
    const next = start + raw.length;
    const count = result && result.TotalRecordCount;
    // Emby can omit totals, or report zero even when rows exist (especially
    // when EnableTotalRecordCount=false). Don't truncate a full sequential page.
    const total = Number.isSafeInteger(count) && count >= 0 && (!raw.length || count >= next) ? count : null;
    const exhausted = raw.length === 0 || !Number.isSafeInteger(next) || (total !== null ? next >= total : raw.length < limit);
    return { items: raw.filter(row => itemId(row && row.Id)).map(row => item(row, features)), total: total,
        exhausted: exhausted, cursor: exhausted ? null : String(next) };
}

// Emby marks intros and credits as chapters rather than as segments.
export function segments(raw) {
    const chapters = records(raw && raw.Chapters);
    const at = type => {
        const chapter = chapters.find(c => c.MarkerType === type && ticks(c.StartPositionTicks) !== undefined);
        return chapter ? ticks(chapter.StartPositionTicks) : undefined;
    };
    const result = [];
    const introStart = at('IntroStart');
    const introEnd = at('IntroEnd');
    const after = (a, b) => a.length > b.length || (a.length === b.length && a > b);
    const runtime = ticks(raw && raw.RunTimeTicks);
    if (introStart !== undefined && introEnd !== undefined && after(introEnd, introStart) && (!runtime || !after(introEnd, runtime)))
        result.push({ type: 'Intro', startTicks: introStart, endTicks: introEnd });
    const credits = at('CreditsStart');
    if (credits !== undefined && runtime !== undefined && after(runtime, credits))
        result.push({ type: 'Outro', startTicks: credits, endTicks: runtime });
    return result;
}

// Emby's documented BIF endpoints are item-scoped, with no media-source selector.
// An alternate version cannot borrow the requested item's index.
export function trickplay(raw, variantId, thumbnails, server, headers) {
    const sources = array(raw && raw.MediaSources);
    const key = itemId(raw && raw.Id);
    const selected = id(variantId);
    const belongs = key && selected && (selected === key
        || sources.length === 1 && id(sources[0] && sources[0].Id) === selected);
    if (!belongs || !thumbnails
        || !records(thumbnails.Thumbnails).some(tile => ticks(tile.PositionTicks) !== undefined))
        return undefined;
    return { format: 'bif', url: server + '/emby/Videos/' + encodeURIComponent(key) + '/index.bif?Width=320',
        headers: headers };
}
