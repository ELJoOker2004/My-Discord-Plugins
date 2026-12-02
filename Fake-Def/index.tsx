/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { disableStyle, enableStyle } from "@api/Styles";
import { UserAreaButton, UserAreaRenderProps } from "@api/UserArea";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import { findByPropsLazy } from "@webpack";
import { AuthenticationStore, ChannelStore, MediaEngineStore, SelectedChannelStore, showToast, UserStore, VoiceActions } from "@webpack/common";

import style from "./style.css?managed";

const settings = definePluginSettings({
    oldIcon: {
        type: OptionType.BOOLEAN,
        description: "Use the old icon style before Discord icon redesign",
        default: false
    },
    iconState: {
        type: OptionType.BOOLEAN,
        description: "Control the icon state",
        default: false,
        hidden: true
    },
    verificationStatus: {
        type: OptionType.STRING,
        description: "Last gateway voice state confirmation",
        default: "off",
        hidden: true
    }
});

const logger = new Logger("Fake Deafen");
const Gateway = findByPropsLazy("getSocket") as { getSocket(): GatewaySocket | undefined; };
const iconSettings: ("oldIcon" | "iconState" | "verificationStatus")[] = ["oldIcon", "iconState", "verificationStatus"];
const stateSettings: ("iconState" | "verificationStatus")[] = ["iconState", "verificationStatus"];

type GatewaySend = (this: GatewaySocket, op: number, data?: unknown, ...args: unknown[]) => unknown;
type GatewaySocket = { send: GatewaySend; };

let patchedSocket: GatewaySocket | undefined;
let previousSend: GatewaySend | undefined;
let patchedSend: GatewaySend | undefined;
let confirmationTimer: ReturnType<typeof setTimeout> | undefined;
let muteWatch: ReturnType<typeof setInterval> | undefined;
let confirmationRetries = 0;
let mutedByPlugin = false;
let changing = false;
let remuting = false;

function Icon({ className }: { className?: string; }) {
    const { oldIcon, iconState, verificationStatus } = settings.use(iconSettings);
    const enabled = iconState;

    const redLinePath = !oldIcon
        ? "M22.7 2.7a1 1 0 0 0-1.4-1.4l-20 20a1 1 0 1 0 1.4 1.4Z"
        : "M23 2.27 21.73 1 1 21.73 2.27 23 23 2.27Z";

    const maskBlackPath = !oldIcon
        ? "M23.27 4.73 19.27 .73 -.27 20.27 3.73 24.27Z"
        : "M23.27 4.54 19.46.73 .73 19.46 4.54 23.27 23.27 4.54Z";

    return (
        <div className="icon-container">
            <svg className={className} width="20" height="20" viewBox="0 0 24 24">
                <path
                    fill={enabled && !oldIcon ? "var(--status-danger)" : "currentColor"}
                    mask={enabled ? "url(#fakeDeafenMask)" : undefined}
                    d="M6 10H6.75C7.44036 10 8 10.5596 8 11.25V14.75C8 15.4404 7.44036 16 6.75 16H6C4.34315 16 3 14.6569 3 13C3 11.3431 4.34315 10 6 10ZM6 10V9C6 5.68629 8.68629 3 12 3C15.3137 3 18 5.68629 18 9V10M18 10H17.25C16.5596 10 16 10.5596 16 11.25V14.75C16 15.4404 16.5596 16 17.25 16H18M18 10C19.6569 10 21 11.3431 21 13C21 14.6569 19.6569 16 18 16M18 16L17.3787 18.4851C17.1561 19.3754 16.3562 20 15.4384 20H13"
                    stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                />
                {enabled && (
                    <>
                        <path fill="var(--status-danger)" d={redLinePath} />
                        <mask id="fakeDeafenMask">
                            <rect fill="white" x="0" y="0" width="24" height="24" />
                            <path fill="black" d={maskBlackPath} />
                        </mask>
                    </>
                )}
                {enabled && verificationStatus !== "off" && (
                    <circle cx="20" cy="19" r="3.5" stroke="var(--background-base-lower)" strokeWidth="1.5"
                        fill={verificationStatus === "confirmed" ? "var(--status-positive)" : verificationStatus === "warning" ? "var(--status-danger)" : "var(--status-warning)"} />
                )}
            </svg>
        </div>
    );
}

function restoreSocket() {
    if (patchedSocket && patchedSend && previousSend && patchedSocket.send === patchedSend)
        patchedSocket.send = previousSend;
    patchedSocket = previousSend = patchedSend = undefined;
}

function getSocket() {
    try {
        return Gateway.getSocket();
    } catch (error) {
        logger.error("Could not find the gateway socket", error);
    }
}

function patchSocket(socket: GatewaySocket) {
    if (patchedSocket === socket && socket.send === patchedSend) return true;
    restoreSocket();

    const original = socket.send;
    const replacement: GatewaySend = function (op, data, ...args) {
        if (op === 4 && settings.store.iconState && typeof data === "object" && data !== null && "channel_id" in data && data.channel_id !== null) {
            data = { ...data, self_mute: true, self_deaf: true };
        }
        return original.call(this, op, data, ...args);
    };

    try {
        socket.send = replacement;
    } catch (error) {
        logger.error("Could not patch the gateway socket", error);
        return false;
    }
    if (socket.send !== replacement) return false;
    patchedSocket = socket;
    previousSend = original;
    patchedSend = replacement;
    return true;
}

function clearConfirmation() {
    if (confirmationTimer) clearTimeout(confirmationTimer);
    confirmationTimer = undefined;
}

function awaitConfirmation(resetRetries = true) {
    clearConfirmation();
    if (resetRetries) confirmationRetries = 0;
    settings.store.verificationStatus = "checking";
    confirmationTimer = setTimeout(() => {
        if (settings.store.iconState && settings.store.verificationStatus === "checking") {
            settings.store.verificationStatus = "unverified";
            showToast({ text: "Discord did not confirm the deafen state. Your microphone is still muted; ask someone in the call to check.", variant: "critical" });
        }
    }, 6000);
}

function warn(message: string) {
    clearConfirmation();
    settings.store.verificationStatus = "warning";
    showToast({ text: message, variant: "critical" });
}

async function waitForMute() {
    for (let attempt = 0; attempt < 10 && !MediaEngineStore.isSelfMute(); attempt++)
        await new Promise(resolve => setTimeout(resolve, 100));
    return MediaEngineStore.isSelfMute();
}

async function keepMuted() {
    if (!settings.store.iconState || MediaEngineStore.isSelfMute() || remuting) return;
    remuting = true;
    warn("Your microphone became unmuted. Fake Deafen is muting it again.");
    try {
        await VoiceActions.toggleSelfMute();
        if (!await waitForMute()) throw new Error("Discord did not mute the microphone");
        if (!settings.store.iconState) return;
        const socket = getSocket();
        awaitConfirmation();
        if (!socket || !sendVoiceState(true, socket)) throw new Error("Could not update the voice state");
    } catch (error) {
        logger.error("Could not keep the microphone muted", error);
        await disableFakeDeafen();
        showToast({ text: "Fake Deafen stopped because your microphone could not be muted.", variant: "critical" });
    } finally {
        remuting = false;
    }
}

function sendVoiceState(enabled: boolean, socket: GatewaySocket) {
    const channelId = SelectedChannelStore.getVoiceChannelId();
    if (!channelId) return false;

    const channel = ChannelStore.getChannel(channelId);
    if (!channel) return false;

    try {
        socket.send(4, {
            guild_id: channel.guild_id ?? null,
            channel_id: channelId,
            self_mute: enabled || MediaEngineStore.isSelfMute(),
            self_deaf: enabled || MediaEngineStore.isSelfDeaf(),
            self_video: MediaEngineStore.isVideoEnabled()
        });
        return true;
    } catch (error) {
        logger.error("Could not update the voice state", error);
        return false;
    }
}

async function disableFakeDeafen(sendUpdate = true) {
    clearConfirmation();
    if (muteWatch) clearInterval(muteWatch);
    muteWatch = undefined;
    settings.store.iconState = false;
    settings.store.verificationStatus = "off";
    const socket = sendUpdate ? getSocket() : undefined;
    if (sendUpdate && socket && SelectedChannelStore.getVoiceChannelId() && !sendVoiceState(false, socket))
        showToast({ text: "Could not restore your voice state. Try changing voice channels.", variant: "critical" });
    restoreSocket();
    if (mutedByPlugin && MediaEngineStore.isSelfMute()) {
        try {
            await VoiceActions.toggleSelfMute();
        } catch (error) {
            logger.error("Could not restore your microphone", error);
        }
    }
    mutedByPlugin = false;
}

async function enableFakeDeafen() {
    if (!SelectedChannelStore.getVoiceChannelId()) {
        showToast({ text: "Join a voice channel before enabling Fake Deafen.", variant: "critical" });
        return;
    }
    const socket = getSocket();
    if (!socket || !patchSocket(socket)) {
        restoreSocket();
        showToast({ text: "Could not connect Fake Deafen to Discord's gateway.", variant: "critical" });
        return;
    }

    settings.store.iconState = true;
    try {
        if (!MediaEngineStore.isSelfMute()) {
            await VoiceActions.toggleSelfMute();
            mutedByPlugin = true;
        }
        if (!await waitForMute()) throw new Error("Discord did not mute the microphone");
        awaitConfirmation();
        if (!sendVoiceState(true, socket)) throw new Error("Discord did not accept the voice state");
        muteWatch = setInterval(() => void keepMuted(), 1000);
    } catch (error) {
        logger.error("Could not enable Fake Deafen", error);
        await disableFakeDeafen();
        showToast({ text: "Could not enable Fake Deafen.", variant: "critical" });
    }
}

async function toggleFakeDeafen() {
    if (changing) return;
    changing = true;
    try {
        if (settings.store.iconState) await disableFakeDeafen();
        else await enableFakeDeafen();
    } finally {
        changing = false;
    }
}

function FakeDeafenButton({ iconForeground, nameplate }: UserAreaRenderProps) {
    const { iconState, verificationStatus } = settings.use(stateSettings);
    const statusText = verificationStatus === "confirmed"
        ? "Discord reported you deafened and muted. Your microphone is muted locally."
        : verificationStatus === "checking"
            ? "Waiting for Discord to confirm the deafen state. Your microphone is muted locally."
            : verificationStatus === "warning"
                ? "Fake Deafen needs attention. Check your microphone and ask someone in the call to verify."
                : "Discord's deafen state is unverified. Your microphone is muted locally; ask someone in the call to check.";

    return (
        <UserAreaButton
            tooltipText={iconState ? `${statusText} Right-click to recheck.` : "Enable Fake Deafen"}
            aria-label={iconState ? `Fake Deafen: ${statusText}` : "Fake Deafen"}
            icon={<Icon className={iconForeground} />}
            role="switch"
            aria-checked={iconState}
            redGlow={iconState && verificationStatus === "confirmed"}
            orangeGlow={iconState && verificationStatus !== "confirmed"}
            plated={nameplate != null}
            onClick={toggleFakeDeafen}
            onContextMenu={event => {
                event.preventDefault();
                if (!settings.store.iconState || changing) return;
                const socket = getSocket();
                awaitConfirmation();
                if (!socket || !MediaEngineStore.isSelfMute() || !sendVoiceState(true, socket)) {
                    warn("Could not recheck Fake Deafen. Your microphone or gateway needs attention.");
                    return;
                }
            }}
        />
    );
}

export default definePlugin({
    name: "Fake Deafen",
    description: "Appear deafened in voice channels while still hearing others. Mutes your microphone and checks Discord's returned voice state.",
    authors: [{ name: "ELJoOker", id: 605894319408283678n }],
    dependencies: ["UserAreaAPI"],
    settings,

    userAreaButton: {
        icon: Icon,
        render: FakeDeafenButton
    },

    flux: {
        CONNECTION_OPEN() {
            if (!settings.store.iconState) return;
            const socket = getSocket();
            awaitConfirmation();
            if (socket && patchSocket(socket) && (!SelectedChannelStore.getVoiceChannelId() || sendVoiceState(true, socket))) {
                return;
            } else {
                void disableFakeDeafen(false);
                showToast({ text: "Fake Deafen stopped after reconnecting.", variant: "critical" });
            }
        },
        AUDIO_TOGGLE_SELF_MUTE() {
            if (settings.store.iconState && !changing) setTimeout(() => void keepMuted(), 0);
        },
        VOICE_STATE_UPDATES({ voiceStates }: { voiceStates: Array<{ userId: string; sessionId?: string; channelId?: string | null; oldChannelId?: string | null; selfDeaf?: boolean; selfMute?: boolean; }>; }) {
            if (!settings.store.iconState) return;
            const state = voiceStates.filter(state => state.userId === UserStore.getCurrentUser().id && state.sessionId === AuthenticationStore.getSessionId()).at(-1);
            if (!state) return;
            if (state.oldChannelId && !state.channelId) {
                void disableFakeDeafen(false);
                return;
            }
            const channelId = SelectedChannelStore.getVoiceChannelId();
            if (state.channelId !== channelId || !channelId) {
                awaitConfirmation();
                return;
            }
            if (state.selfDeaf && state.selfMute && MediaEngineStore.isSelfMute() && !MediaEngineStore.isSelfDeaf()) {
                clearConfirmation();
                confirmationRetries = 0;
                if (settings.store.verificationStatus !== "confirmed")
                    showToast({ text: "Discord reports you deafened, and your microphone is muted.", variant: "success" });
                settings.store.verificationStatus = "confirmed";
            } else if (settings.store.verificationStatus !== "warning") {
                const socket = getSocket();
                if (confirmationRetries++ === 0 && socket) {
                    awaitConfirmation(false);
                    if (sendVoiceState(true, socket)) return;
                }
                warn("Discord did not report you deafened and muted. Ask someone in the call to check.");
            }
        }
    },

    start() {
        enableStyle(style);
        settings.store.iconState = false;
        settings.store.verificationStatus = "off";
    },
    stop() {
        clearConfirmation();
        if (muteWatch) clearInterval(muteWatch);
        muteWatch = undefined;
        settings.store.iconState = false;
        settings.store.verificationStatus = "off";
        const socket = getSocket();
        if (socket && SelectedChannelStore.getVoiceChannelId()) sendVoiceState(false, socket);
        restoreSocket();
        if (mutedByPlugin && MediaEngineStore.isSelfMute()) {
            try {
                Promise.resolve(VoiceActions.toggleSelfMute()).catch(error => logger.error("Could not restore your microphone", error));
            } catch (error) {
                logger.error("Could not restore your microphone", error);
            }
        }
        mutedByPlugin = false;
        disableStyle(style);
    }
});
