import { AppError } from "./errors";
import * as bot from "./botApi";
import * as media from "./botMedia";
import { saveBlob } from "./botMedia";
import type { Backend, StatusResponse, UserInfo } from "./types";

let booted = false;
let connected = false;
let user: UserInfo | null = null;
let chat: { id: string; title: string } | null = null;
let lastError: string | null = null;
let verified = false;

async function boot(): Promise<void> {
  if (!booted) {
    booted = true;
    const s = bot.loadSettings();
    user = s.bot;
    chat = s.chat;
    connected = Boolean(s.token);
  }
  if (!connected) return;
  if (!verified) {
    try {
      const me = await bot.getMe(bot.loadSettings().token);
      user = bot.toUserInfo(me);
      const s = bot.loadSettings();
      bot.saveSettings({ ...s, bot: user });
      lastError = null;
      verified = true;
    } catch (e) {
      const message = e instanceof AppError ? e.message : "Cannot reach Telegram.";
      if (e instanceof AppError && e.code === "BAD_TOKEN") {
        // Telegram rejected the token: forget it so the setup screen shows again.
        const s = bot.loadSettings();
        bot.saveSettings({ ...s, token: "", bot: null, chat: null });
        connected = false;
        user = null;
        chat = null;
        lastError = message;
      } else {
        // Network problem: keep the saved bot and the cached gallery.
        lastError = message;
      }
    }
  }
  if (connected && chat) {
    try {
      await media.loadChat(chat.id);
    } catch {
      /* ignore */
    }
  }
}

export const botBackend: Backend = {
  async getStatus(): Promise<StatusResponse> {
    await boot();
    const totals = connected && chat ? media.getTotals() : { total: 0, photos: 0, videos: 0 };
    return {
      connected,
      user,
      error: lastError,
      chat: connected ? chat : null,
      index: media.getIndexStatus(),
      indexed: connected && chat ? media.isIndexed(chat.id) : false,
      totals,
    };
  },

  async loginWithToken(rawToken: string): Promise<void> {
    const token = bot.normalizeToken(rawToken);
    if (!bot.isTokenFormat(token)) {
      throw new AppError(
        "BAD_TOKEN_FORMAT",
        "Enter the bot token from @BotFather. It looks like 123456789:AA… (numbers, a colon, then letters).",
      );
    }
    let me: bot.BotUser;
    try {
      me = await bot.getMe(token);
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError("NETWORK", "Cannot reach Telegram. Check your internet connection and try again.", 503);
    }
    const prev = bot.loadSettings();
    const sameBot = prev.token === token;
    const info = bot.toUserInfo(me);
    if (!sameBot) {
      // A different bot: its files and chat list are not valid for the old one.
      await media.clearAll();
    }
    bot.saveSettings({ token, bot: info, chat: sameBot ? prev.chat : null });
    connected = true;
    user = info;
    chat = sameBot ? prev.chat : null;
    lastError = null;
    verified = true;
    booted = true;
    media.reset();
    if (chat) {
      try {
        await media.loadChat(chat.id);
      } catch {
        /* ignore */
      }
    }
  },

  async logout(): Promise<void> {
    await media.clearAll();
    bot.saveSettings({ token: "", bot: null, chat: null });
    connected = false;
    user = null;
    chat = null;
    lastError = null;
    verified = false;
    booted = true;
  },

  async listChats() {
    return media.discoverChats();
  },

  async selectChat(chatId: string | null, title: string | null): Promise<void> {
    const s = bot.loadSettings();
    if (!chatId) {
      chat = null;
      bot.saveSettings({ ...s, chat: null });
      media.reset();
      return;
    }
    chat = { id: chatId, title: title || "Untitled chat" };
    bot.saveSettings({ ...s, chat });
    await media.loadChat(chatId);
  },

  async startIndex(mode) {
    return media.startIndex(mode);
  },

  async getIndexStatus() {
    return media.getIndexStatus();
  },

  async getTimeline() {
    return media.getTimeline();
  },

  async queryMedia(params) {
    return media.query(params);
  },

  async thumbUrl(item) {
    return media.thumbUrl(item);
  },

  async fileUrl(item) {
    const file = await media.getFile(item);
    return file.url;
  },

  async saveFile(item) {
    const file = await media.getFile(item);
    await saveBlob(file.name, file.mime, file.blob);
  },

  async clearFileCache() {
    await media.clearFiles();
  },
};
