export class AppError extends Error {
  code: string;
  status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status;
  }
}

export function botErrorText(description: string, errorCode = 0): string {
  const d = String(description || "").trim();
  const low = d.toLowerCase();
  if (errorCode === 401 || low.includes("unauthorized")) {
    return "The bot token is not valid. Copy the token again from @BotFather.";
  }
  if (errorCode === 409 || low.includes("webhook")) {
    return "This bot has a webhook set in another program. Remove the webhook, then try again.";
  }
  if (errorCode === 429 || low.includes("too many requests")) {
    return "Telegram asked to slow down. Wait a moment and try again.";
  }
  if (low.includes("file is too big")) {
    return "Telegram will not let a bot download files larger than 20 MB.";
  }
  if (low.includes("file_id") || low.includes("wrong file")) {
    return "Telegram cannot find this file anymore. Try Sync new.";
  }
  if (low.includes("chat not found")) {
    return "The bot cannot find this chat. Add the bot to the chat first.";
  }
  if (low.includes("not enough rights") || low.includes("chat_admin_required")) {
    return "The bot needs to be an admin in this chat.";
  }
  if (errorCode === 403 || low.includes("forbidden") || low.includes("bot was kicked") || low.includes("bot was blocked")) {
    return "The bot is not in this chat anymore. Add the bot to the chat again.";
  }
  if (/network|fetch|offline|timed? ?out|abort/i.test(d)) {
    return "Cannot reach Telegram. Check your internet connection and try again.";
  }
  return d || "Telegram returned an error. Try again.";
}
