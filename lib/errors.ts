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

export function errorCode(e: unknown): string {
  const anyE = e as { errorMessage?: string; message?: string } | undefined;
  return String(anyE?.errorMessage ?? anyE?.message ?? e ?? "");
}

export function tgErrorText(e: unknown): string {
  const code = errorCode(e);
  if (code.includes("FLOOD_WAIT")) return "Telegram asked to wait a moment. Try again shortly.";
  if (code.includes("PHONE_CODE_INVALID")) return "The login code is wrong. Check the code and try again.";
  if (code.includes("PHONE_CODE_EXPIRED")) return "The login code has expired. Start again to get a new code.";
  if (code.includes("PASSWORD_HASH_INVALID")) return "The 2-step verification password is wrong.";
  if (code.includes("PHONE_PASSWORD_FLOOD")) return "Too many password attempts. Try again later.";
  if (code.includes("PHONE_NUMBER_INVALID")) return "The phone number is not valid. Use the full international format, for example +14155550123.";
  if (code.includes("PHONE_NUMBER_BANNED") || code.includes("PHONE_NUMBER_FLOOD")) return "Telegram blocked this phone number for login attempts. Try again later.";
  if (code.includes("API_ID_INVALID") || code.includes("API_ID_PUBLISHED_FLOOD")) return "The API ID or API hash is not valid. Check the values from my.telegram.org.";
  if (code.includes("AUTH_KEY") || code.includes("SESSION_REVOKED") || code.includes("USER_DEACTIVATED")) return "The Telegram session is not valid anymore. Connect again.";
  if (code.includes("CHAT_ADMIN_REQUIRED")) return "Your account does not have access to this chat.";
  if (code.includes("PEER_ID_INVALID") || code.includes("CHANNEL_PRIVATE")) return "The chat is not accessible from your account. Check that you are still a member.";
  return code || "Something went wrong.";
}

export function isAuthError(e: unknown): boolean {
  const code = errorCode(e);
  return [
    "AUTH_KEY_UNREGISTERED",
    "AUTH_KEY_INVALID",
    "SESSION_REVOKED",
    "SESSION_EXPIRED",
    "USER_DEACTIVATED",
    "AUTH_KEY_DUPLICATED",
  ].some((part) => code.includes(part));
}
