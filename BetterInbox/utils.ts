/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { DataStore } from "@api/index";
import { Logger } from "@utils/Logger";
import { findByCodeLazy, findByPropsLazy } from "@webpack";
import { ChannelStore, lodash, MessageStore, ReadStateUtils, RecentMentionsStore, RelationshipStore, SelectedChannelStore, UserGuildSettingsStore, UserStore } from "@webpack/common";

import { settings } from "./settings";
import { ActivityKind, ActivityMeta, AnyUser, InboxRecord, RawAuthor, RawMessage, StoredEntry, StoredEntrySnapshot, SyntheticOpts, TabConfig } from "./types";

const logger = new Logger("BetterInbox");
const LOG_KEY = "BetterInbox_log_v2";

const createMessageRecord: (raw: RawMessage) => InboxRecord = findByCodeLazy(".createFromServer(", ".isBlockedForMessage", "messageReference:");
const RecentMentionsActions: {
    fetchRecentMentions(options: { before?: string; limit: number; guildId: string | null; roles: boolean; everyone: boolean; }): Promise<void>;
} = findByPropsLazy("fetchRecentMentions", "deleteRecentMention");

export function fetchNativeMentions(before?: string) {
    if (RecentMentionsStore.loading) return;
    const channel = ChannelStore.getChannel(SelectedChannelStore.getChannelId());
    void RecentMentionsActions.fetchRecentMentions({
        before,
        limit: 25,
        guildId: RecentMentionsStore.guildFilter === "THIS_SERVER" ? channel?.getGuildId() ?? null : null,
        roles: RecentMentionsStore.roleFilter,
        everyone: RecentMentionsStore.everyoneFilter
    }).catch(err => logger.error("Could not load mentions", err));
}

export function getNativeMentions(): InboxRecord[] {
    try {
        const native = RecentMentionsStore.getMentions();
        return Array.isArray(native) ? native : [];
    } catch (err) {
        // The store find can fail if accessed before the inbox modules load
        logger.warn("RecentMentionsStore unavailable", err);
        return [];
    }
}

export const TABS: TabConfig[] = [
    { id: 9, label: "All", settingKey: "showAllTab", kinds: null, includeDiscordMentions: true },
    { id: 10, label: "Mentions", settingKey: "showMentionsTab", kinds: ["reply", "blocked-mention", "mention-edit"], includeDiscordMentions: true },
    { id: 11, label: "Reactions", settingKey: "showReactionsTab", kinds: ["reaction"] },
    { id: 12, label: "Activity", settingKey: "showActivityTab", kinds: ["thread-created", "forum-reply", "pinned", "group-add", "friend-request", "friend-added", "scheduled-event"] }
];

let activityLog: StoredEntry[] = [];
export const logSubscribers = new Set<() => void>();
export const userMessagedChannelIds = new Set<string>();

export function getActivityLog(): StoredEntry[] {
    return activityLog;
}

export function notifyLogChange() {
    for (const cb of logSubscribers) {
        try { cb(); } catch (err) { logger.error("subscriber error", err); }
    }
}

export function shortenContent(content: string, max = 100): string {
    if (!content) return "";
    const oneLine = content.replace(/\s+/g, " ").trim();
    return oneLine.length > max ? oneLine.slice(0, max - 1) + "…" : oneLine;
}

export function userToJson(user: AnyUser | undefined, fallbackId?: string): RawAuthor {
    if (!user) return { id: fallbackId ?? "0", username: "Unknown", discriminator: "0000", avatar: null, bot: false };
    return {
        id: user.id ?? fallbackId ?? "0",
        username: user.username ?? "Unknown",
        global_name: user.globalName ?? user.global_name ?? undefined,
        discriminator: user.discriminator ?? "0000",
        avatar: user.avatar ?? null,
        bot: !!user.bot,
        public_flags: user.publicFlags ?? user.public_flags ?? 0
    };
}

export function makeSyntheticRaw(opts: SyntheticOpts): RawMessage {
    const guildId = opts.referenceGuildId ?? ChannelStore.getChannel(opts.channelId)?.guild_id;
    return {
        id: opts.id,
        type: 0,
        channel_id: opts.channelId,
        guild_id: guildId,
        author: opts.author,
        content: opts.content,
        timestamp: new Date().toISOString(),
        edited_timestamp: null,
        mention_everyone: false,
        mentions: [],
        mention_roles: [],
        message_reference: opts.referenceMessageId ? {
            channel_id: opts.referenceChannelId ?? opts.channelId,
            message_id: opts.referenceMessageId,
            guild_id: guildId
        } : undefined,
        referenced_message: null
    };
}

function entryTimestamp(e: StoredEntry): number {
    const t = e.raw.timestamp;
    return t ? Date.parse(t) : 0;
}

function recordTimestamp(rec: InboxRecord): number {
    const t = rec.timestamp as Date | string | undefined;
    if (!t) return 0;
    return typeof t === "string" ? Date.parse(t) : t.valueOf();
}

function buildRecord(raw: RawMessage, kind: ActivityKind, meta?: ActivityMeta): InboxRecord | null {
    try {
        const ref = raw.message_reference ?? raw.messageReference;
        const targetRaw = (kind === "reaction" || kind === "thread-created" || kind === "pinned") && ref?.message_id
            ? {
                ...raw,
                id: ref.message_id,
                channel_id: ref.channel_id ?? raw.channel_id,
                guild_id: ref.guild_id ?? raw.guild_id
            }
            : raw;
        const rec = createMessageRecord(targetRaw);
        rec._betterInboxKind = kind;
        if (meta) rec._betterInboxMeta = meta;
        return rec;
    } catch (err) {
        logger.error("createMessageRecord failed", err);
        return null;
    }
}

function ensureRecord(entry: StoredEntry): InboxRecord | null {
    if (entry.record) return entry.record;
    if (entry.recordFailed) return null;
    const rec = buildRecord(entry.raw, entry.kind, entry.meta);
    if (!rec) {
        entry.recordFailed = true;
        return null;
    }
    entry.record = rec;
    return rec;
}

function doPersist() {
    const toSave: StoredEntrySnapshot[] = activityLog.map(e => ({
        kind: e.kind,
        id: e.id,
        raw: e.raw,
        meta: e.meta,
        read: !!e.read
    }));
    DataStore.set(LOG_KEY, toSave).catch(err => logger.error("persist failed", err));
}

// Serializing the whole log on every event gets expensive with a large log,
// so writes are coalesced. flushPersist() must run on plugin stop.
let persistTimer: ReturnType<typeof setTimeout> | undefined;

function persist() {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
        persistTimer = undefined;
        doPersist();
    }, 800);
}

export function flushPersist() {
    if (!persistTimer) return;
    clearTimeout(persistTimer);
    persistTimer = undefined;
    doPersist();
}

function tabKindFilter(tabId: number): Set<ActivityKind> | null | undefined {
    const cfg = TABS.find(t => t.id === tabId);
    if (!cfg) return undefined;
    return cfg.kinds === null ? null : new Set(cfg.kinds);
}

export function markTabRead(tabId: number): boolean {
    const allowed = tabKindFilter(tabId);
    if (allowed === undefined) return false;
    let changed = false;
    for (const e of activityLog) {
        if (!e.read && !shouldDropEntry(e) && (allowed === null || allowed.has(e.kind))) {
            e.read = true;
            changed = true;
        }
    }
    if (changed) {
        persist();
        notifyLogChange();
    }
    return changed;
}

export function getUnreadCount(tabId: number): number {
    const allowed = tabKindFilter(tabId);
    if (allowed === undefined) return 0;
    let count = 0;
    for (const e of activityLog) {
        if (!e.read && !shouldDropEntry(e) && (allowed === null || allowed.has(e.kind))) count++;
    }
    return count;
}

export function markEntryRead(id: string, ack = false) {
    const entry = activityLog.find(e => e.id === id);
    if (!entry || entry.read) return;
    entry.read = true;
    if (ack) {
        const channel = ChannelStore.getChannel(entry.raw.channel_id);
        if (channel) ReadStateUtils.ackChannel(channel);
    }
    persist();
    notifyLogChange();
}

export function pushEntry(kind: ActivityKind, id: string, raw: RawMessage, meta?: ActivityMeta) {
    if (activityLog.some(e => e.id === id)) return;
    const cleanRaw = lodash.cloneDeep(raw);
    const cleanMeta = meta ? lodash.cloneDeep(meta) : undefined;
    const record = buildRecord(cleanRaw, kind, cleanMeta);
    if (!record) return;

    activityLog.push({ kind, id, raw: cleanRaw, meta: cleanMeta, record, read: false });
    activityLog.sort((a, b) => entryTimestamp(b) - entryTimestamp(a));

    const limit = Number(settings.store.amountToKeep) | 0;
    if (limit > 0) {
        while (activityLog.length > limit) activityLog.pop();
    }

    persist();
    notifyLogChange();
}

export function deleteEntry(id: string) {
    const before = activityLog.length;
    activityLog = activityLog.filter(e => e.id !== id);
    if (activityLog.length !== before) {
        persist();
        notifyLogChange();
    }
}

export function clearTab(tabId: number) {
    const cfg = TABS.find(t => t.id === tabId);
    if (!cfg) return;
    if (cfg.kinds === null) {
        activityLog = [];
    } else {
        const allowed = new Set(cfg.kinds);
        activityLog = activityLog.filter(e => !allowed.has(e.kind));
    }
    persist();
    notifyLogChange();
}

function shouldDropForFilters(channelId: string, mentionEveryone: boolean, hasRoleMention: boolean, mentions: Array<{ id?: string; } | string> | undefined): boolean {
    if (settings.store.ignoreEveryoneAndRoleMentions) {
        const selfId = UserStore.getCurrentUser()?.id;
        if (selfId) {
            const directlyMentioned = Array.isArray(mentions) && mentions.some(m => (typeof m === "string" ? m : m.id) === selfId);
            if ((mentionEveryone || hasRoleMention) && !directlyMentioned) return true;
        }
    }

    if (settings.store.ignoreMutedServers) {
        const guildId = ChannelStore.getChannel(channelId)?.guild_id;
        if (guildId && UserGuildSettingsStore.isMuted(guildId)) return true;
    }

    return false;
}

function shouldDropEntry(e: StoredEntry): boolean {
    const { raw } = e;
    const hasRoleMention = Array.isArray(raw.mention_roles) && raw.mention_roles.length > 0;
    return shouldDropForFilters(raw.channel_id, !!raw.mention_everyone, hasRoleMention, raw.mentions);
}

function shouldDropNative(rec: InboxRecord): boolean {
    const hasRoleMention = Array.isArray(rec.mentionRoles) && rec.mentionRoles.length > 0;
    return shouldDropForFilters(rec.channel_id, !!rec.mentionEveryone, hasRoleMention, rec.mentions as Array<{ id?: string; } | string>);
}

export function getDisplayMessages(tabId: number, limit = Infinity): { messages: InboxRecord[]; total: number; } {
    const cfg = TABS.find(t => t.id === tabId);
    if (!cfg) return { messages: [], total: 0 };
    const allowed = cfg.kinds === null ? null : new Set(cfg.kinds);

    // Sort and filter on raw data; only the visible page gets turned into
    // (expensive) message records via ensureRecord.
    const items: Array<{ ts: number; entry?: StoredEntry; native?: InboxRecord; }> = [];
    for (const e of activityLog) {
        if (allowed && !allowed.has(e.kind)) continue;
        if (shouldDropEntry(e)) continue;
        items.push({ ts: entryTimestamp(e), entry: e });
    }
    if (cfg.includeDiscordMentions && settings.store.includeDiscordMentions) {
        for (const rec of getNativeMentions()) {
            if (shouldDropNative(rec)) continue;
            items.push({ ts: recordTimestamp(rec), native: rec });
        }
    }
    items.sort((a, b) => b.ts - a.ts);

    const messages: InboxRecord[] = [];
    for (const item of items) {
        if (messages.length >= limit) break;
        const rec = item.native ?? (item.entry ? ensureRecord(item.entry) : null);
        if (rec) messages.push(rec);
    }
    return { messages, total: items.length };
}

function isReplyToMe(message: RawMessage, selfId: string): boolean {
    const ref = message.message_reference ?? message.messageReference;
    if (!ref?.message_id) return false;
    const refMsg = message.referenced_message ?? message.referencedMessage;
    let originalAuthorId = refMsg?.author?.id;
    if (!originalAuthorId) {
        const stored = MessageStore.getMessage(ref.channel_id ?? message.channel_id, ref.message_id);
        originalAuthorId = stored?.author.id;
    }
    return originalAuthorId === selfId;
}

function mentionsUser(message: RawMessage, userId: string): boolean {
    const mentions = message.mentions ?? [];
    return mentions.some(m => (typeof m === "string" ? m : m.id) === userId);
}

function handleSilentReply(message: RawMessage, selfId: string): boolean {
    if (!settings.store.includeReplies) return false;
    // Only type 19 (REPLY): forwards and crossposts also carry a
    // message_reference and would otherwise false-positive here.
    if (message.type !== 19) return false;
    if (settings.store.ignoreSelf && message.author?.id === selfId) return false;
    if (settings.store.ignoreBots && message.author?.bot) return false;
    if (!isReplyToMe(message, selfId)) return false;
    if (mentionsUser(message, selfId)) return false;
    pushEntry("reply", "reply:" + message.id, message);
    return true;
}

function handleForumReply(message: RawMessage, selfId: string): boolean {
    if (!settings.store.includeForumReplies) return false;
    if (message.author?.id === selfId) return false;
    if (settings.store.ignoreBots && message.author?.bot) return false;
    const channel = ChannelStore.getChannel(message.channel_id);
    if (!channel) return false;
    if (channel.type !== 10 && channel.type !== 11 && channel.type !== 12) return false;

    let isRelevant = channel.ownerId === selfId;
    if (!isRelevant && channel.parent_id) {
        const originMsg = MessageStore.getMessage(channel.parent_id, channel.id);
        if (originMsg?.author.id === selfId) isRelevant = true;
    }
    if (!isRelevant && channel.member) isRelevant = true;
    if (!isRelevant && userMessagedChannelIds.has(channel.id)) isRelevant = true;
    if (!isRelevant && channel.memberIdsPreview?.includes(selfId)) isRelevant = true;
    if (!isRelevant) return false;

    pushEntry("forum-reply", "forum:" + message.id, message, { threadOrForumName: channel.name });
    return true;
}

function handlePinSystemMessage(message: RawMessage, selfId: string): boolean {
    if (!settings.store.includePins) return false;
    if (message.type !== 6) return false;
    const ref = message.message_reference ?? message.messageReference;
    if (!ref?.message_id) return false;
    const pinned = MessageStore.getMessage(ref.channel_id ?? message.channel_id, ref.message_id);
    if (!pinned) return false;
    if (pinned.author.id !== selfId) return false;
    pushEntry("pinned", "pin:" + message.id, message, {
        pinnedContent: pinned.content,
        pinnerName: message.author?.global_name ?? message.author?.username ?? ""
    });
    return true;
}

function handleBlockedMention(message: RawMessage, selfId: string): boolean {
    if (!settings.store.includeBlockedMentions) return false;
    if (!message.author?.id) return false;
    if (!RelationshipStore.isBlocked(message.author.id)) return false;
    if (!mentionsUser(message, selfId)) return false;
    pushEntry("blocked-mention", "blocked:" + message.id, message);
    return true;
}

function handleMentionEdit(message: RawMessage, selfId: string): boolean {
    if (!settings.store.includeMentionEdits) return false;
    const editedTs = message.edited_timestamp ?? message.editedTimestamp;
    if (!editedTs) return false;
    if (message.author?.id === selfId) return false;
    if (settings.store.ignoreBots && message.author?.bot) return false;
    if (!mentionsUser(message, selfId)) return false;
    const entryId = `edit:${message.id}:${editedTs}`;
    if (activityLog.some(e => e.id === entryId)) return true;
    // Keep only the latest edit entry per message instead of one per edit
    activityLog = activityLog.filter(e => !e.id.startsWith(`edit:${message.id}:`));
    pushEntry("mention-edit", entryId, message);
    return true;
}

export function processMessageCreate(message: RawMessage | undefined) {
    if (!message) return;
    const selfId = UserStore.getCurrentUser()?.id;
    if (!selfId) return;
    if (message.type === 6) {
        handlePinSystemMessage(message, selfId);
        return;
    }
    if (handleSilentReply(message, selfId)) return;
    if (handleBlockedMention(message, selfId)) return;
    handleForumReply(message, selfId);
}

export function processMessageUpdate(message: RawMessage | undefined) {
    if (!message) return;
    const selfId = UserStore.getCurrentUser()?.id;
    if (!selfId) return;
    handleMentionEdit(message, selfId);
}

export async function loadActivityLog() {
    const raw = (await DataStore.get<StoredEntrySnapshot[]>(LOG_KEY)) ?? [];
    activityLog = [];
    for (const entry of raw) {
        if (!entry?.raw) continue;
        // Records are built lazily when first displayed (see ensureRecord);
        // building them all here would block startup with large logs.
        activityLog.push({
            kind: entry.kind,
            id: entry.id,
            raw: entry.raw,
            meta: entry.meta,
            read: !!entry.read
        });
    }
    activityLog.sort((a, b) => entryTimestamp(b) - entryTimestamp(a));
}
