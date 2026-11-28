import React from "react";
import { getDisplayName } from "@/lib/utils";

/**
 * Dashboard greeting. The old version also showed "Discipline / Journal / Check-in" streak tiles and
 * an "AI Profile %" ring — but those numbers were computed from formulas (e.g. journal streak was always
 * 14 once any trade existed), not from real streak data, and it logged the whole user object to the
 * console on every render. Removed until real streaks are tracked.
 */
export default function DailyCommandCenter({ user, profile }) {
  const firstName = profile?.display_name?.split(" ")[0] || getDisplayName(user);
  return (
    <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Welcome back, {firstName}</h1>
  );
}
