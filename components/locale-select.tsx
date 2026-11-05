"use client";

import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

/**
 * Default-locale picker bound to the locales configured on the selected search source.
 * When the config lists no locales (or hasn't loaded), it falls back to a free-text input
 * that commits on blur, so the user is never blocked.
 */
export function LocaleSelect({
  id,
  value,
  locales,
  onChange,
  loading = false,
  disabled = false,
  fallback,
}: {
  id: string;
  value: string;
  /** Locales from the Search Configuration API for the selected index. */
  locales: string[];
  onChange: (locale: string) => void;
  loading?: boolean;
  disabled?: boolean;
  /** Used when the free-text input is cleared. */
  fallback: string;
}) {
  if (loading) {
    return (
      <Select value={value} disabled>
        <SelectTrigger id={id} className="w-full font-mono">
          <SelectValue placeholder="Loading locales…" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={value || fallback}>{value || fallback}</SelectItem>
        </SelectContent>
      </Select>
    );
  }

  if (locales.length === 0) {
    return <FreeTextLocale id={id} value={value} onChange={onChange} disabled={disabled} fallback={fallback} />;
  }

  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger id={id} className="w-full font-mono">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {locales.map((locale) => (
          <SelectItem key={locale} value={locale} className="font-mono">
            {locale}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function FreeTextLocale({
  id,
  value,
  onChange,
  disabled,
  fallback,
}: {
  id: string;
  value: string;
  onChange: (locale: string) => void;
  disabled: boolean;
  fallback: string;
}) {
  // Local draft so typing doesn't re-run previews on every keystroke; committed on blur/Enter.
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    onChange(draft.trim() || fallback);
    setDraft(null);
  };

  return (
    <Input
      id={id}
      value={draft ?? value}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
      title="This push source's config doesn't list locales, so enter one manually."
      className="font-mono"
      spellCheck={false}
      disabled={disabled}
    />
  );
}
