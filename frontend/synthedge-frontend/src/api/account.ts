import { apiClient } from "@/api/client";

/**
 * Permanently deletes the signed-in user's account and personal data.
 * `password` is required for password accounts; Google-only accounts (no password) only need
 * `confirm: "DELETE"`. The server re-checks both — the UI is not the security boundary.
 */
export async function deleteAccount(input: { password?: string; confirm: string }): Promise<void> {
  await apiClient.post<{ ok: boolean }>("/account/delete", input);
}
